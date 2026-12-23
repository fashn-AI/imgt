import { config } from "../imgt.config";
import { DERIVATIVE_PREFIX } from "./constants";
import { errorResponse, ImageError, logError } from "./http";
import { derivativeKey, normalizeSourceUrl, sourceCacheTag } from "./options";

// Workers Cache accepts up to 100 tags per purge, and each source has one.
export const MAX_PURGE_URLS = 100;

interface PurgeDependencies {
  token: string | undefined;
  allowedHosts: readonly string[];
  purgeDerivatives: (keys: string[]) => Promise<void>;
  purgeEdge: (tags: string[]) => Promise<void>;
}

// https://developers.cloudflare.com/workers/examples/protect-against-timing-attacks/
function isAuthorized(request: Request, token: string): boolean {
  const encoder = new TextEncoder();
  const given = encoder.encode(request.headers.get("authorization") ?? "");
  const expected = encoder.encode(`Bearer ${token}`);
  // Comparing on a length mismatch too avoids revealing the token's length.
  return given.byteLength === expected.byteLength
    ? crypto.subtle.timingSafeEqual(given, expected)
    : !crypto.subtle.timingSafeEqual(given, given);
}

// Every R2 key one source can have under the current renderer version.
function sourceDerivativeKeys(sourceUrl: string): Promise<string[]> {
  const { widths, qualities } = config.transforms;
  return Promise.all(
    widths.flatMap((width) =>
      qualities.map((quality) =>
        derivativeKey(DERIVATIVE_PREFIX, { sourceUrl, width, quality }),
      ),
    ),
  );
}

// POST /purge {"urls": [...]} removes every cached size of each source.
export async function handlePurge(
  request: Request,
  deps: PurgeDependencies,
): Promise<Response> {
  if (!deps.token) return errorResponse("purge is not configured", 403);
  if (!isAuthorized(request, deps.token))
    return errorResponse("unauthorized", 401);

  const body = (await request.json().catch(() => null)) as {
    urls?: unknown;
  } | null;
  const urls = body?.urls;
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_PURGE_URLS)
    return errorResponse(
      `body must be {"urls": [...]} with 1 to ${MAX_PURGE_URLS} source URLs`,
    );

  const sources = new Set<string>();
  const invalid: { url: unknown; error: string }[] = [];
  for (const url of urls) {
    try {
      const source = typeof url === "string" ? url : "";
      sources.add(normalizeSourceUrl(source, deps.allowedHosts));
    } catch (cause) {
      if (!(cause instanceof ImageError)) throw cause;
      invalid.push({ url, error: cause.message });
    }
  }
  const headers = { "cache-control": "no-store" };
  if (invalid.length)
    return Response.json(
      { error: "invalid source URLs", invalid },
      { status: 400, headers },
    );

  try {
    const keys = await Promise.all([...sources].map(sourceDerivativeKeys));
    const tags = await Promise.all([...sources].map(sourceCacheTag));
    // R2 first, or a request could refill the edge from R2.
    await deps.purgeDerivatives(keys.flat());
    await deps.purgeEdge(tags);
  } catch (cause) {
    // Deleting twice is harmless, so callers retry the whole request.
    logError("purge_failed", cause);
    return errorResponse("purge failed, retry later", 503, "60");
  }
  return Response.json({ purged: sources.size }, { headers });
}
