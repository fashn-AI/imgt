import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { config } from "../imgt.config";
import { DERIVATIVE_PREFIX } from "../src/constants";
import { handleGateway } from "../src/gateway";
import { derivativeKey } from "../src/options";
import {
  handlePurge,
  handlePurgeJob,
  MAX_PURGE_URLS,
  purgeJobRequest,
} from "../src/purge";
import { createHarness, deferred, imageRequest } from "./helpers";

const TOKEN = "test-purge-token";
const SOURCE = "https://images.unsplash.com/photo.jpg";
const OTHER = "https://images.unsplash.com/other.jpg";

function purgeRequest(
  body: unknown,
  authorization: string | null = `Bearer ${TOKEN}`,
  method = "POST",
): Request {
  return new Request("https://img.example/purge", {
    method,
    headers: authorization ? { authorization } : {},
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function sourceRequest(source: string, width: number, quality: number) {
  return new Request(
    `https://img.example/image?url=${encodeURIComponent(source)}&w=${width}&q=${quality}`,
  );
}

// Computed independently of src/purge.ts so the test checks the contract.
async function allKeys(sourceUrl: string): Promise<string[]> {
  const keys: string[] = [];
  for (const width of config.transforms.widths)
    for (const quality of config.transforms.qualities)
      keys.push(
        await derivativeKey(DERIVATIVE_PREFIX, { sourceUrl, width, quality }),
      );
  return keys;
}

const tag = (sourceUrl: string) =>
  `imgt-source-${createHash("sha256").update(sourceUrl).digest("hex")}`;

test("purge refuses unconfigured, missing, wrong and non-bearer credentials before reading the body", async () => {
  const unconfigured = createHarness();
  const refused = await unconfigured.gateway(purgeRequest({ urls: [SOURCE] }));
  assert.equal(refused.status, 403);
  assert.equal(await refused.text(), "purge is not configured");
  assert.equal(refused.headers.get("cache-control"), "no-store");

  const h = createHarness({ purgeToken: TOKEN });
  for (const authorization of [
    null,
    "Bearer",
    "Bearer ",
    "Bearer wrong-token",
    `Bearer ${TOKEN}x`,
    `Basic ${TOKEN}`,
    TOKEN,
  ]) {
    const response = await h.gateway(
      purgeRequest({ urls: [SOURCE] }, authorization),
    );
    assert.equal(response.status, 401, String(authorization));
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const get = await h.gateway(purgeRequest(null, `Bearer ${TOKEN}`, "GET"));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.deepEqual(h.bucket.deleteCalls, []);
  assert.deepEqual(h.edge.purges, []);
  // The scheme is case-insensitive, like other HTTP auth schemes.
  const ok = await h.gateway(
    purgeRequest({ urls: [SOURCE] }, `bearer ${TOKEN}`),
  );
  assert.equal(ok.status, 200);
});

test("purge skips the public rate limiter and leaves it unspent", async () => {
  let limited = 0;
  const response = await handleGateway(purgeRequest({ urls: [SOURCE] }), {
    allowedHosts: ["images.unsplash.com"],
    imageCache: {
      fetch: async () => {
        throw new Error("purge must not reach the image cache");
      },
    },
    rateLimiter: {
      limit: async () => {
        limited++;
        return { success: false };
      },
    },
    purge: (request) =>
      handlePurge(request, {
        token: TOKEN,
        allowedHosts: ["images.unsplash.com"],
        purgeDerivatives: async () => new Response(null, { status: 204 }),
        purgeEdge: async () => ({ success: true, errors: [] }),
      }),
  });
  assert.equal(response.status, 200);
  assert.equal(limited, 0);
});

test("purge deletes all 192 R2 keys of a source in batches and keeps other sources", async () => {
  const h = createHarness({ purgeToken: TOKEN });
  for (const [width, quality] of [
    [16, 50],
    [640, 77],
    [3840, 100],
  ])
    for (const source of [SOURCE, OTHER])
      assert.equal(
        (await h.gateway(sourceRequest(source, width, quality))).status,
        200,
      );
  await h.drain();
  assert.equal(h.bucket.objects.size, 6);

  const response = await h.gateway(purgeRequest({ urls: [SOURCE] }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { urls: 1, derivatives: 192 });
  const expected = await allKeys(SOURCE);
  assert.equal(expected.length, 192);
  assert.equal(new Set(expected).size, 192);
  assert.deepEqual(h.bucket.deleteCalls, [expected]);
  assert.equal(h.bucket.objects.size, 3);
  const others = new Set(await allKeys(OTHER));
  for (const key of h.bucket.objects.keys()) assert.ok(others.has(key));

  // Six sources make 1,152 keys: R2 takes at most 1,000 per call.
  h.bucket.deleteCalls.length = 0;
  const many = Array.from(
    { length: 6 },
    (_, i) => `https://images.unsplash.com/${i}.jpg`,
  );
  assert.equal((await h.gateway(purgeRequest({ urls: many }))).status, 200);
  assert.deepEqual(
    h.bucket.deleteCalls.map((keys) => keys.length),
    [1000, 152],
  );
});

test("purge retries a failed R2 batch once, like other store calls", async () => {
  const h = createHarness({ purgeToken: TOKEN });
  const deleteKeys = h.bucket.delete.bind(h.bucket);
  let failures = 1;
  h.bucket.delete = async (keys) => {
    if (failures-- > 0) throw new Error("delete: injected R2 failure (10001)");
    await deleteKeys(keys);
  };
  assert.equal((await h.gateway(purgeRequest({ urls: [SOURCE] }))).status, 200);
  assert.equal(h.bucket.deleteCalls.length, 1);

  // A failure that survives the retry reports an error and skips the edge.
  h.bucket.delete = async () => {
    throw new Error("delete: injected R2 failure (10001)");
  };
  const failed = await h.gateway(purgeRequest({ urls: [SOURCE] }));
  assert.equal(failed.status, 502);
  assert.equal(h.edge.purges.length, 1);
});

test("image responses carry the source tag and purge removes every size from the edge", async () => {
  const h = createHarness({ purgeToken: TOKEN, edgeCache: true });
  const sizes = [
    [64, 50],
    [640, 77],
    [1920, 90],
  ];
  for (const [width, quality] of sizes)
    for (const source of [SOURCE, OTHER]) {
      const response = await h.gateway(sourceRequest(source, width, quality));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-tag"), null);
    }
  await h.drain();
  assert.equal(h.edge.entries.size, 6);
  for (const entry of h.edge.entries.values())
    assert.ok([tag(SOURCE), tag(OTHER)].includes(entry.tags[0]));

  // The fragment is dropped before caching, so it is dropped before purging.
  const response = await h.gateway(purgeRequest({ urls: [`${SOURCE}#top`] }));
  assert.equal(response.status, 200);
  assert.deepEqual(h.edge.purges, [[tag(SOURCE)]]);
  assert.equal(h.edge.entries.size, 3);
  for (const entry of h.edge.entries.values())
    assert.deepEqual(entry.tags, [tag(OTHER)]);
});

test("after a purge the next request misses, refetches the source and drops a removed image", async () => {
  let status = 200;
  const h = createHarness({
    purgeToken: TOKEN,
    edgeCache: true,
    sourceFetch: async () =>
      status === 200
        ? new Response("source", {
            headers: {
              "content-type": "image/jpeg",
              "cache-control": "max-age=259200",
            },
          })
        : new Response(null, { status }),
  });
  const first = await h.gateway(imageRequest());
  assert.equal(first.headers.get("x-imgt-cache"), "MISS");
  await h.drain();
  assert.equal(
    (await h.gateway(imageRequest())).headers.get("x-imgt-cache"),
    "EDGE",
  );
  assert.equal(h.downloads, 1);

  assert.equal((await h.gateway(purgeRequest({ urls: [SOURCE] }))).status, 200);
  assert.equal(h.bucket.objects.size, 0);
  const refetched = await h.gateway(imageRequest());
  assert.equal(refetched.status, 200);
  assert.equal(refetched.headers.get("x-imgt-cache"), "MISS");
  assert.equal(h.downloads, 2);
  await h.drain();
  assert.equal(h.bucket.objects.size, 1);

  // The usual case: the original was deleted before the purge.
  status = 404;
  assert.equal((await h.gateway(purgeRequest({ urls: [SOURCE] }))).status, 200);
  const removed = await h.gateway(imageRequest());
  assert.equal(removed.status, 404);
  assert.equal(removed.headers.get("cache-control"), "no-store");
  assert.equal(h.downloads, 3);
  await h.drain();
  assert.equal(h.bucket.objects.size, 0);
  assert.equal(h.edge.entries.size, 0);
});

test("purge refuses invalid URLs and lists them without deleting anything", async () => {
  const h = createHarness({ purgeToken: TOKEN });
  const response = await h.gateway(
    purgeRequest({
      urls: [
        SOURCE,
        "https://evil.example/photo.jpg",
        "http://images.unsplash.com/photo.jpg",
        "not a url",
        42,
      ],
    }),
  );
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: "invalid source URLs",
    invalid: [
      {
        index: 1,
        url: "https://evil.example/photo.jpg",
        error: "source host is not allowed: evil.example",
      },
      {
        index: 2,
        url: "http://images.unsplash.com/photo.jpg",
        error: "url must use HTTPS",
      },
      {
        index: 3,
        url: "not a url",
        error: "url must be an absolute HTTPS URL",
      },
      { index: 4, url: 42, error: "url must be a string" },
    ],
  });
  for (const body of [
    null,
    {},
    { urls: [] },
    { urls: SOURCE },
    { urls: Array(MAX_PURGE_URLS + 1).fill(SOURCE) },
  ])
    assert.equal(
      (await h.gateway(purgeRequest(body))).status,
      400,
      JSON.stringify(body)?.slice(0, 40),
    );
  const malformed = await h.gateway(
    new Request("https://img.example/purge", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{",
    }),
  );
  assert.equal(malformed.status, 400);
  assert.deepEqual(h.bucket.deleteCalls, []);
  assert.deepEqual(h.edge.purges, []);
});

test("the Durable Object recomputes keys only for normalized allowed sources", async () => {
  const purged: string[][] = [];
  const deps = {
    allowedHosts: ["images.unsplash.com"],
    purge: async (keys: string[]) => {
      purged.push(keys);
    },
  };
  for (const sourceUrls of [
    ["https://evil.example/photo.jpg"],
    [`${SOURCE}#top`],
    ["derivatives/v5/anything.webp"],
    Array(MAX_PURGE_URLS + 1).fill(SOURCE),
  ])
    assert.equal(
      (await handlePurgeJob(purgeJobRequest(sourceUrls), deps)).status,
      400,
    );
  assert.equal(
    (await handlePurgeJob(purgeJobRequest([SOURCE]), deps)).status,
    204,
  );
  assert.deepEqual(purged, [await allKeys(SOURCE)]);
});

test("purging is idempotent, including sources that were never cached", async () => {
  const h = createHarness({ purgeToken: TOKEN, edgeCache: true });
  await h.gateway(imageRequest());
  await h.drain();
  for (let i = 0; i < 2; i++) {
    const response = await h.gateway(
      purgeRequest({ urls: [SOURCE, SOURCE, OTHER] }),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { urls: 2, derivatives: 384 });
  }
  assert.equal(h.bucket.objects.size, 0);
  assert.equal(h.edge.entries.size, 0);
  assert.deepEqual(h.edge.purges, [
    [tag(SOURCE), tag(OTHER)],
    [tag(SOURCE), tag(OTHER)],
  ]);
});

test("an edge purge failure is reported as retryable after R2 is cleared", async () => {
  const h = createHarness({
    purgeToken: TOKEN,
    edgePurge: async () => ({
      success: false,
      errors: [{ code: 1134, message: "rate limited" }],
    }),
  });
  await h.gateway(imageRequest());
  await h.drain();
  const response = await h.gateway(purgeRequest({ urls: [SOURCE] }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "60");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: "edge cache purge failed",
    errors: [{ code: 1134, message: "rate limited" }],
  });
  assert.equal(h.bucket.objects.size, 0);
});

test("a transform running during a purge answers with no-store and never persists", async () => {
  const transforming = deferred();
  const release = deferred();
  const h = createHarness({
    purgeToken: TOKEN,
    edgeCache: true,
    transform: async (body) => {
      await new Response(body).arrayBuffer();
      transforming.resolve();
      await release.promise;
      return new Response("webp-before-purge");
    },
  });
  const pending = Promise.all([
    h.gateway(imageRequest()),
    h.gateway(imageRequest()),
  ]);
  await transforming.promise;
  assert.equal((await h.gateway(purgeRequest({ urls: [SOURCE] }))).status, 200);
  release.resolve();
  for (const response of await pending) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  await h.drain();
  assert.equal(h.bucket.puts, 0);
  assert.equal(h.bucket.objects.size, 0);
  assert.equal(h.edge.entries.size, 0);
});

test("a purge waits for an in-flight R2 write, deletes it, then purges the edge", async () => {
  const h = createHarness({ purgeToken: TOKEN, edgeCache: true });
  const writing = deferred();
  h.bucket.putGate = writing.promise;
  const first = await h.gateway(imageRequest());
  assert.equal(first.headers.get("x-imgt-cache"), "MISS");
  assert.equal(h.bucket.puts, 1);
  assert.equal(h.edge.entries.size, 1);

  let finished = false;
  const purging = h
    .gateway(purgeRequest({ urls: [SOURCE] }))
    .then((response) => {
      finished = true;
      return response;
    });
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Neither R2 deletion nor the edge purge may finish before the write lands.
  assert.equal(finished, false);
  assert.deepEqual(h.edge.purges, []);
  writing.resolve();
  assert.equal((await purging).status, 200);
  assert.equal(h.bucket.objects.size, 0);
  assert.equal(h.edge.entries.size, 0);

  // The next request starts a new job and persists normally.
  h.bucket.putGate = undefined;
  const next = await h.gateway(imageRequest());
  assert.equal(next.headers.get("x-imgt-cache"), "MISS");
  assert.equal(h.downloads, 2);
  await h.drain();
  assert.equal(h.bucket.objects.size, 1);
});
