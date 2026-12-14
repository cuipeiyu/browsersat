/**
 * Browsersat Worker
 *
 * Single-resource backup API for the Browsersat browser extension.
 * One fixed path, three verbs:
 *
 *   HEAD /bookmarks — metadata of the latest snapshot (ETag / X-SHA256 /
 *                     X-Device / X-Uploaded-At); If-None-Match with the
 *                     content hash returns 304 so clients poll almost for free
 *   GET  /bookmarks — download the latest snapshot (gzip or plain JSON bytes)
 *   PUT  /bookmarks — upload a snapshot (gzip JSON). Stored whole:
 *                     latest + history/{YYYY-MM}/{ts}.json
 *                     Dedupe: identical content hash → 204
 *                     Lazy cleanup: after the 20th of the month, the first
 *                     upload also deletes the previous month's history
 *
 * Auth: Bearer token compared through a SHA-256 digest (constant-length
 * comparison, no length leakage).
 * Storage: R2 via binding only. The bucket stays private — no r2.dev,
 * no custom domain, no S3 keys. All object keys are derived from the
 * server-side "bookmarks/" prefix; clients cannot target arbitrary keys.
 *
 * Semantics: pure overwrite backup (last-write-wins). uploadedAt always comes
 * from the Worker's server clock — client clocks are not trusted. No merging,
 * no conflict resolution on the server side.
 *
 * Object layout:
 *   bookmarks/latest.json                 customMetadata: {sha256, device, uploadedAt}
 *   bookmarks/history/YYYY-MM/<ts>.json   one snapshot per real change; rolled
 *                                         over by the cron and/or a bucket
 *                                         lifecycle rule (35 days)
 */

interface Env {
  BUCKET: R2Bucket;
  AUTH_TOKEN: string;
}

const SNAPSHOT_PATH = "/bookmarks";
const PREFIX = "bookmarks/";
const LATEST_KEY = PREFIX + "latest.json";
const HISTORY_PREFIX = PREFIX + "history/";
const MAX_BODY_BYTES = 20 * 1024 * 1024;

// ---------------------------------------------------------------- helpers

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer));
}

function sanitizeHeader(v: string | null, max = 64): string {
  if (!v) return "unknown";
  const cleaned = v.replace(/[^\x20-\x7e]/g, "").slice(0, max);
  return cleaned || "unknown";
}

/** Constant-time-ish token check: compare digests instead of raw strings. */
async function authorized(req: Request, env: Env): Promise<boolean> {
  const token = env.AUTH_TOKEN;
  if (!token) return false;
  const got = req.headers.get("Authorization") ?? "";
  const [a, b] = await Promise.all([
    sha256(new TextEncoder().encode(got)),
    sha256(new TextEncoder().encode("Bearer " + token)),
  ]);
  return a === b;
}

function monthKey(d: Date): string {
  return d.toISOString().slice(0, 7); // YYYY-MM (UTC)
}

function previousMonth(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return monthKey(d);
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  // Bodyless statuses (204/304) must not carry a body.
  if (status === 204 || status === 304) {
    return new Response(null, { status, headers });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * CORS headers. The caller is a browser extension service worker talking to an
 * API guarded by a Bearer token; no cookies or ambient credentials are ever
 * involved, so a permissive origin is safe here and lets users point the
 * extension at any Worker URL without manifest-declared host permissions.
 */
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, If-None-Match, X-Device, X-SHA256, Content-Type",
  "Access-Control-Max-Age": "86400",
};

/** Translate R2 object metadata into public response headers. */
function objectHeaders(obj: R2Object): Record<string, string> {
  const h: Record<string, string> = {
    ...CORS,
    ETag: obj.etag ?? "",
    "Cache-Control": "no-store",
    "Content-Type": obj.httpMetadata?.contentType ?? "application/gzip",
  };
  if (obj.size != null) h["Content-Length"] = String(obj.size);
  if (obj.uploaded) h["Last-Modified"] = obj.uploaded.toUTCString();
  const meta = obj.customMetadata ?? {};
  if (meta.sha256) h["X-SHA256"] = meta.sha256;
  if (meta.device) h["X-Device"] = meta.device;
  if (meta.uploadedAt) h["X-Uploaded-At"] = meta.uploadedAt;
  return h;
}

// ---------------------------------------------------------------- handlers

async function handleHead(req: Request, env: Env): Promise<Response> {
  const obj = await env.BUCKET.head(LATEST_KEY);
  if (!obj) return json(404, { error: "not found" }, CORS);

  const meta = obj.customMetadata ?? {};
  const headers = objectHeaders(obj);

  // 304 is decided on the content hash. The raw ETag is a fingerprint of the
  // compressed bytes, which is not stable across devices/compressors.
  const inm = req.headers.get("If-None-Match");
  if (inm && meta.sha256) {
    const candidates = inm.split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
    if (candidates.includes(meta.sha256)) {
      return new Response(null, {
        status: 304,
        headers: { ...CORS, ETag: `"${meta.sha256}"` },
      });
    }
  }
  return new Response(null, { status: 200, headers });
}

async function handleGet(env: Env): Promise<Response> {
  const obj = await env.BUCKET.get(LATEST_KEY);
  if (!obj) return json(404, { error: "not found" }, CORS);
  const headers = objectHeaders(obj);
  return new Response(obj.body, { status: 200, headers });
}

async function gunzip(raw: Uint8Array): Promise<Uint8Array> {
  // gzip magic bytes: 1f 8b
  if (!(raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b)) return raw;
  const stream = new Response(raw).body!.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function isGzip(raw: Uint8Array): boolean {
  return raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
}

async function handlePut(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length === 0) return json(400, { error: "empty body" }, CORS);
  if (raw.length > MAX_BODY_BYTES) return json(413, { error: "too large" }, CORS);

  let jsonBytes: Uint8Array;
  try {
    jsonBytes = await gunzip(raw);
  } catch {
    return json(400, { error: "invalid gzip stream" }, CORS);
  }
  if (jsonBytes.length > MAX_BODY_BYTES) return json(413, { error: "too large" }, CORS);

  let data: { roots?: unknown };
  try {
    data = JSON.parse(new TextDecoder().decode(jsonBytes));
  } catch {
    return json(400, { error: "invalid json" }, CORS);
  }
  if (!data || typeof data !== "object" || data.roots === undefined) {
    return json(400, { error: "not a bookmark snapshot (missing roots)" }, CORS);
  }

  // Content signature: prefer the client-supplied X-SHA256. Clients hash the
  // guid-stripped snapshot (stable across devices) — a value the server cannot
  // recompute from the raw bytes, since the wire format still carries guids
  // for restore alignment. Fall back to hashing the body for bare clients.
  const claimed = sanitizeHeader(req.headers.get("X-SHA256"), 64).toLowerCase();
  const sha = /^[0-9a-f]{64}$/.test(claimed) ? claimed : await sha256(jsonBytes);
  const device = sanitizeHeader(req.headers.get("X-Device"));
  // Arbitration always uses the server clock; client clocks are not trusted.
  const uploadedAt = new Date().toISOString();

  // Dedupe: skip the write entirely when content is unchanged.
  const cur = await env.BUCKET.head(LATEST_KEY);
  if (cur?.customMetadata?.sha256 === sha) {
    return json(204, { skipped: "identical", sha256: sha }, { ...CORS, "X-SHA256": sha });
  }

  const httpMetadata: R2HTTPMetadata = {
    contentType: isGzip(raw) ? "application/gzip" : "application/json",
  };
  const customMetadata = { sha256: sha, device, uploadedAt };

  // History snapshot: a write-once object, key derived from server time so the
  // client cannot choose where to write.
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const historyKey = `${HISTORY_PREFIX}${monthKey(now)}/${ts}.json`;
  await env.BUCKET.put(historyKey, raw, { httpMetadata, customMetadata });

  // Overwrite latest (last-write-wins).
  await env.BUCKET.put(LATEST_KEY, raw, { httpMetadata, customMetadata });

  // Lazy cleanup: after the 20th (UTC) the first upload also wipes the
  // previous month's history. Idempotent.
  if (now.getUTCDate() >= 20) {
    ctx.waitUntil(deleteMonthPrefix(env, previousMonth(now)).catch(() => {}));
  }

  const fresh = await env.BUCKET.head(LATEST_KEY);
  return json(200, { ok: true, sha256: sha, history_key: historyKey }, {
    ...CORS,
    ETag: fresh?.etag ?? "",
    "X-SHA256": sha,
    "X-Uploaded-At": uploadedAt,
  });
}

async function deleteMonthPrefix(env: Env, month: string): Promise<number> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("bad month");
  const prefix = `${HISTORY_PREFIX}${month}/`;
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const listing: R2Objects = await env.BUCKET.list({ prefix, cursor, limit: 500 });
    if (listing.objects.length > 0) {
      await env.BUCKET.delete(listing.objects.map((o) => o.key));
      deleted += listing.objects.length;
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
  return deleted;
}

// ---------------------------------------------------------------- router

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const path = new URL(req.url).pathname;
    // Fixed path only (trailing slash tolerated).
    if (path !== SNAPSHOT_PATH && path !== SNAPSHOT_PATH + "/") {
      return json(404, { error: "not found" }, CORS);
    }

    if (!(await authorized(req, env))) return json(401, { error: "unauthorized" }, CORS);

    switch (req.method) {
      case "HEAD":
        return handleHead(req, env);
      case "GET":
        return handleGet(env);
      case "PUT":
        return handlePut(req, env, ctx);
      default:
        return json(405, { error: "method not allowed" }, { ...CORS, Allow: "GET, HEAD, PUT" });
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // Monthly cron (UTC): delete the previous month's history.
    const month = previousMonth();
    const deleted = await deleteMonthPrefix(env, month);
    console.log(`cleanup ${month}: deleted ${deleted} objects`);
    ctx.waitUntil(Promise.resolve());
  },
};
