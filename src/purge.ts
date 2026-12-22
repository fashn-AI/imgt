import { config } from "../imgt.config";
import { DERIVATIVE_PREFIX } from "./constants";
import { errorResponse, failureResponse, ImageError } from "./http";
import { derivativeKey, normalizeSourceUrl } from "./options";

// One edge purge call accepts up to 100 tags, one per source URL.
export const MAX_PURGE_URLS = 100;
const MAX_PURGE_BODY_BYTES = 256 * 1024;
const encoder = new TextEncoder();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// Every size and quality of one source shares this tag in Workers Cache.
export async function sourceCacheTag(sourceUrl: string): Promise<string> {
  return `imgt-source-${await sha256Hex(sourceUrl)}`;
}

// Every R2 key one source can have under the current renderer version.
export async function sourceDerivativeKeys(
  sourceUrl: string,
): Promise<string[]> {
  const keys: Promise<string>[] = [];
  for (const width of config.transforms.widths)
    for (const quality of config.transforms.qualities)
      keys.push(
        derivativeKey(DERIVATIVE_PREFIX, { sourceUrl, width, quality }),
      );
  return Promise.all(keys);
}

// Hashing first gives both values one length, and the loop reads every byte.
async function tokensMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [given, expected].map(async (value) => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(value),
      );
      return new Uint8Array(digest);
    }),
  );
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const response = Response.json(body, { status, headers });
  response.headers.set("cache-control", "no-store");
  return response;
}

export interface EdgePurgeResult {
  success: boolean;
  errors: { code: number; message: string }[];
}

interface PurgeDependencies {
  token: string | undefined;
  allowedHosts: readonly string[];
  // Deletes the R2 derivatives through the coordinator.
  purgeDerivatives: (sourceUrls: string[]) => Promise<Response>;
  // Purges the image entrypoint's Workers Cache by tag.
  purgeEdge: (tags: string[]) => Promise<EdgePurgeResult>;
}

// POST /purge {"urls": [...]} removes every cached size of each source.
export async function handlePurge(
  request: Request,
  deps: PurgeDependencies,
): Promise<Response> {
  if (request.method !== "POST")
    return new Response("method not allowed", {
      status: 405,
      headers: { allow: "POST", "cache-control": "no-store" },
    });
  if (!deps.token) return errorResponse("purge is not configured", 403);
  const credential = /^Bearer +(\S+) *$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!credential || !(await tokensMatch(credential, deps.token))) {
    const response = errorResponse("unauthorized", 401);
    response.headers.set("www-authenticate", "Bearer");
    return response;
  }

  let urls: unknown;
  try {
    const body = await request.text();
    if (encoder.encode(body).byteLength > MAX_PURGE_BODY_BYTES)
      return errorResponse("purge body is too large", 413);
    urls = (JSON.parse(body) as { urls?: unknown } | null)?.urls;
  } catch {
    return errorResponse('body must be JSON: {"urls": ["https://..."]}');
  }
  if (!Array.isArray(urls) || urls.length === 0)
    return errorResponse("urls must be a non-empty array");
  if (urls.length > MAX_PURGE_URLS)
    return errorResponse(`urls accepts at most ${MAX_PURGE_URLS} entries`);

  const sourceUrls = new Set<string>();
  const invalid: { index: number; url: unknown; error: string }[] = [];
  urls.forEach((url, index) => {
    try {
      if (typeof url !== "string")
        throw new ImageError("url must be a string", 400);
      sourceUrls.add(normalizeSourceUrl(url, deps.allowedHosts));
    } catch (cause) {
      invalid.push({
        index,
        url,
        error: cause instanceof ImageError ? cause.message : "invalid url",
      });
    }
  });
  // Nothing is purged unless every URL is valid. A URL the gateway refuses
  // cannot be served, so it has nothing to purge either.
  if (invalid.length > 0)
    return json({ error: "invalid source URLs", invalid }, 400);

  const sources = [...sourceUrls];
  try {
    // R2 first: purging the edge first would let a request refill it from R2.
    const deleted = await deps.purgeDerivatives(sources);
    if (!deleted.ok) {
      console.error(
        JSON.stringify({
          event: "purge_failed",
          stage: "r2",
          status: deleted.status,
          error: await deleted.text(),
        }),
      );
      return errorResponse("derivative purge failed", 502);
    }
    await deleted.body?.cancel();
    const edge = await deps.purgeEdge(
      await Promise.all(sources.map(sourceCacheTag)),
    );
    if (!edge.success) {
      console.error(
        JSON.stringify({
          event: "purge_failed",
          stage: "edge",
          errors: edge.errors,
        }),
      );
      // Purging is idempotent, so the caller can retry the whole request.
      return json(
        { error: "edge cache purge failed", errors: edge.errors },
        503,
        { "retry-after": "60" },
      );
    }
  } catch (cause) {
    return failureResponse(cause);
  }
  console.log(JSON.stringify({ event: "purge", urls: sources.length }));
  return json({
    urls: sources.length,
    derivatives:
      sources.length *
      config.transforms.widths.length *
      config.transforms.qualities.length,
  });
}

// The Durable Object revalidates sources and computes keys itself, so the
// Worker cannot ask it to delete anything else.
export async function handlePurgeJob(
  request: Request,
  deps: {
    allowedHosts: readonly string[];
    purge: (keys: string[]) => Promise<void>;
  },
): Promise<Response> {
  let sourceUrls: string[];
  try {
    const body = (await request.json()) as { sourceUrls?: unknown };
    if (
      !Array.isArray(body.sourceUrls) ||
      body.sourceUrls.length > MAX_PURGE_URLS ||
      body.sourceUrls.some(
        (url) =>
          typeof url !== "string" ||
          normalizeSourceUrl(url, deps.allowedHosts) !== url,
      )
    )
      throw new Error("invalid purge job");
    sourceUrls = body.sourceUrls;
  } catch {
    return errorResponse("invalid purge job");
  }
  try {
    const keys = (
      await Promise.all(sourceUrls.map(sourceDerivativeKeys))
    ).flat();
    await deps.purge(keys);
    return new Response(null, { status: 204 });
  } catch (cause) {
    return failureResponse(cause);
  }
}

export function purgeJobRequest(sourceUrls: string[]): Request {
  return new Request("http://container/purge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceUrls }),
  });
}
