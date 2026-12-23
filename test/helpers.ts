import { DerivativeStore, type DerivativeBucket } from "../src/store";
import { TransformCoordinator, type Transform } from "../src/coordinator";
import { handleImageJob, routeImage } from "../src/service";
import { jobRequest } from "../src/jobs";
import { handleGateway } from "../src/gateway";
import type { SourceFetch } from "../src/source";
import { handlePurge } from "../src/purge";
import { timingSafeEqual } from "node:crypto";

// Workers add this to Web Crypto; Node.js only has it in node:crypto.
crypto.subtle.timingSafeEqual ??= (a, b) =>
  timingSafeEqual(a as Uint8Array, b as Uint8Array);

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export class MemoryBucket implements DerivativeBucket {
  readonly objects = new Map<
    string,
    { body: ArrayBuffer; customMetadata: Record<string, string> }
  >();
  puts = 0;
  reads = 0;
  putGate?: Promise<void>;
  failPuts = false;
  failNextGets = 0;
  failNextPuts = 0;
  async get(key: string) {
    this.reads += 1;
    if (this.failNextGets > 0) {
      this.failNextGets -= 1;
      throw new Error("get: injected R2 failure (10001)");
    }
    const value = this.objects.get(key);
    return value
      ? {
          body: new Response(value.body).body!,
          customMetadata: { ...value.customMetadata },
        }
      : null;
  }
  async put(key: string, body: ArrayBuffer, options: R2PutOptions) {
    this.puts += 1;
    await this.putGate;
    if (this.failPuts) throw new Error("injected persistence failure");
    if (this.failNextPuts > 0) {
      this.failNextPuts -= 1;
      throw new Error("put: injected R2 failure (10001)");
    }
    this.objects.set(key, {
      body: body.slice(0),
      customMetadata: { ...options.customMetadata },
    });
  }
  deleteCalls: string[][] = [];
  async delete(keys: string | string[]) {
    const list = typeof keys === "string" ? [keys] : keys;
    this.deleteCalls.push([...list]);
    for (const key of list) this.objects.delete(key);
  }
}

// A Workers Cache stand-in: stores cacheable 200s by URL, consumes Cache-Tag,
// and answers repeats with cf-cache-status HIT until a tag purge removes them.
export class EdgeCache {
  readonly entries = new Map<
    string,
    { body: ArrayBuffer; headers: Headers; tags: string[] }
  >();
  readonly purges: string[][] = [];
  constructor(
    private readonly origin: { fetch(request: Request): Promise<Response> },
  ) {}
  async fetch(request: Request): Promise<Response> {
    const entry = this.entries.get(request.url);
    if (entry) {
      const headers = new Headers(entry.headers);
      headers.set("cf-cache-status", "HIT");
      return new Response(entry.body.slice(0), { headers });
    }
    const response = await this.origin.fetch(request);
    const cacheControl = response.headers.get("cache-control") ?? "";
    if (response.status !== 200 || !/max-age=[1-9]/.test(cacheControl))
      return response;
    const body = await response.arrayBuffer();
    const headers = new Headers(response.headers);
    const tags = (headers.get("cache-tag") ?? "")
      .split(",")
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean);
    headers.delete("cache-tag");
    this.entries.set(request.url, { body, headers, tags });
    headers.set("cf-cache-status", "MISS");
    return new Response(body.slice(0), { headers });
  }
  async purge(tags: string[]): Promise<void> {
    this.purges.push(tags);
    const purged = new Set(tags.map((tag) => tag.toLowerCase()));
    for (const [url, entry] of this.entries)
      if (entry.tags.some((tag) => purged.has(tag))) this.entries.delete(url);
  }
}

export function imageRequest(suffix = "", headers?: HeadersInit): Request {
  return new Request(
    `https://img.example/image?url=${encodeURIComponent(`https://images.unsplash.com/photo.jpg${suffix}`)}&w=640`,
    { headers },
  );
}

export function createHarness(
  options: {
    rendererVersion?: string;
    allowedHosts?: readonly string[];
    sourceFetch?: SourceFetch;
    transform?: Transform;
    prepare?: (signal: AbortSignal) => Promise<void>;
    timeoutMs?: number;
    purgeToken?: string;
    // Puts the Workers Cache stand-in in front of the image entrypoint.
    edgeCache?: boolean;
  } = {},
) {
  const bucket = new MemoryBucket();
  const store = new DerivativeStore(bucket, 0);
  const background: Promise<void>[] = [];
  const waitUntil = (promise: Promise<void>) => {
    background.push(promise);
  };
  let downloads = 0;
  let transforms = 0;
  const allowedHosts = options.allowedHosts ?? ["images.unsplash.com"];
  const coordinator = new TransformCoordinator({
    allowedHosts,
    store,
    waitUntil,
    timeoutMs: options.timeoutMs,
    prepare: options.prepare,
    rendererVersion: options.rendererVersion,
    sourceFetch: async (url, init) => {
      downloads += 1;
      return options.sourceFetch
        ? options.sourceFetch(url, init)
        : new Response("source", { headers: { "content-type": "image/jpeg" } });
    },
    transform: async (...args) => {
      transforms += 1;
      if (options.transform) return options.transform(...args);
      await new Response(args[0]).arrayBuffer();
      return new Response(`webp-${transforms}`);
    },
  });
  const resize = (job: Parameters<Transform>[1]) => coordinator.resize(job);
  const imageJob = (request: Request) =>
    handleImageJob(request, { allowedHosts, store, resize, waitUntil });
  const imageCache = {
    fetch: (request: Request) =>
      routeImage(request, {
        allowedHosts,
        resize: (job) => imageJob(jobRequest(job)),
      }),
  };
  const edge = new EdgeCache(imageCache);
  let queued: { tag: string; delay: number }[] = [];
  const edgePurges = {
    async sendBatch(
      messages: Iterable<MessageSendRequest<string>>,
      options?: QueueSendBatchOptions,
    ) {
      for (const { body } of messages)
        queued.push({ tag: body, delay: options?.delaySeconds ?? 0 });
      return { metadata: { metrics: {} } } as QueueSendBatchResponse;
    },
  };
  const gateway = (request: Request) =>
    handleGateway(request, {
      allowedHosts,
      imageCache: options.edgeCache ? edge : imageCache,
      rateLimiter: { limit: async () => ({ success: true }) },
      purge: (request) =>
        handlePurge(request, {
          token: options.purgeToken,
          allowedHosts,
          purgeDerivatives: (keys) => coordinator.purge(keys),
          edgePurges,
        }),
    });
  return {
    bucket,
    store,
    edge,
    imageCache,
    imageJob,
    gateway,
    get downloads() {
      return downloads;
    },
    get transforms() {
      return transforms;
    },
    edgePurges,
    // Delivers queued edge purges in one batch, as the queue consumer does.
    async deliverEdgePurges(elapsedSeconds = 0) {
      const due = queued.filter(({ delay }) => delay <= elapsedSeconds);
      queued = queued.filter(({ delay }) => delay > elapsedSeconds);
      if (due.length) await edge.purge(due.map(({ tag }) => tag));
    },
    async drain() {
      while (background.length) await Promise.all(background.splice(0));
    },
  };
}
