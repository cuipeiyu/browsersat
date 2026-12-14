import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, it, expect } from "vitest";
import worker from "../src";

// Snapshot payload used across tests.
function snapshot(body: Record<string, unknown>): string {
  return JSON.stringify(body);
}

const AUTH = { Authorization: "Bearer " + (env.AUTH_TOKEN as string) };

async function putSnapshot(body: string, extra: Record<string, string> = {}) {
  return SELF.fetch("http://example.com/bookmarks", {
    method: "PUT",
    headers: { ...AUTH, "X-Device": "test-device", ...extra },
    body,
  });
}

async function clearBucket() {
  // Remove all objects so tests start from an empty bucket.
  const listing = await env.BUCKET.list();
  if (listing.objects.length > 0) {
    await env.BUCKET.delete(listing.objects.map((o) => o.key));
  }
}

describe("browsersat worker", () => {
  beforeEach(async () => {
    await clearBucket();
  });

  it("rejects unauthenticated requests", async () => {
    const res = await SELF.fetch("http://example.com/bookmarks", { method: "HEAD" });
    expect(res.status).toBe(401);
  });

  it("rejects unknown paths", async () => {
    const res = await SELF.fetch("http://example.com/other", { headers: AUTH });
    expect(res.status).toBe(404);
  });

  it("answers 404 HEAD/GET when nothing was uploaded yet", async () => {
    const head = await SELF.fetch("http://example.com/bookmarks", { method: "HEAD", headers: AUTH });
    expect(head.status).toBe(404);
    const get = await SELF.fetch("http://example.com/bookmarks", { headers: AUTH });
    expect(get.status).toBe(404);
  });

  it("stores an upload and exposes metadata headers", async () => {
    const body = snapshot({ roots: { bookmark_bar: { guid: "1", children: [] } } });
    const put = await putSnapshot(body);
    expect(put.status).toBe(200);
    expect(put.headers.get("X-SHA256")).toBeTruthy();
    expect(put.headers.get("X-Device")).toBe("test-device");
    expect(put.headers.get("X-Uploaded-At")).toBeTruthy();

    const head = await SELF.fetch("http://example.com/bookmarks", { method: "HEAD", headers: AUTH });
    expect(head.status).toBe(200);
    expect(head.headers.get("X-SHA256")).toBe(put.headers.get("X-SHA256"));
  });

  it("dedupes identical content with 204", async () => {
    const body = snapshot({ roots: { same: true } });
    const first = await putSnapshot(body);
    expect(first.status).toBe(200);
    const second = await putSnapshot(body);
    expect(second.status).toBe(204);
    expect(second.headers.get("X-SHA256")).toBe(first.headers.get("X-SHA256"));
  });

  it("returns 304 on HEAD when If-None-Match carries the current hash", async () => {
    const body = snapshot({ roots: { a: 1 } });
    const put = await putSnapshot(body);
    const sha = put.headers.get("X-SHA256")!;

    const head = await SELF.fetch("http://example.com/bookmarks", {
      method: "HEAD",
      headers: { ...AUTH, "If-None-Match": `"${sha}"` },
    });
    expect(head.status).toBe(304);

    const headMiss = await SELF.fetch("http://example.com/bookmarks", {
      method: "HEAD",
      headers: { ...AUTH, "If-None-Match": '"deadbeef"' },
    });
    expect(headMiss.status).toBe(200);
  });

  it("rejects payloads without roots", async () => {
    const res = await putSnapshot(snapshot({ nope: true }));
    expect(res.status).toBe(400);
  });

  it("accepts gzip payloads and round-trips through GET", async () => {
    const body = snapshot({ roots: { gz: true } });
    const compressed = new Response(
      new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"))
    );
    const gzBytes = new Uint8Array(await compressed.arrayBuffer());

    const put = await SELF.fetch("http://example.com/bookmarks", {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "application/gzip" },
      body: gzBytes,
    });
    expect(put.status).toBe(200);

    const get = await SELF.fetch("http://example.com/bookmarks", { headers: AUTH });
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("application/gzip");
    const roundTripped = await get.text();
    expect(JSON.parse(roundTripped)).toEqual({ roots: { gz: true } });
  });

  it("keeps a history object per real change", async () => {
    await putSnapshot(snapshot({ roots: { v: 1 } }));
    await putSnapshot(snapshot({ roots: { v: 2 } }));
    // Identical content must not create history entries.
    await putSnapshot(snapshot({ roots: { v: 2 } }));

    const listing = await env.BUCKET.list({ prefix: "bookmarks/history/" });
    expect(listing.objects.length).toBe(2);
  });

  it("honors a client-supplied X-SHA256 content signature", async () => {
    // The extension hashes the guid-stripped snapshot, a value the server
    // cannot recompute from the raw bytes — so PUT must store what the
    // client claims, and dedupe must compare against it.
    const sha = "a".repeat(64);
    const first = await putSnapshot(snapshot({ roots: { v: 1 } }), { "X-SHA256": sha });
    expect(first.status).toBe(200);
    expect(first.headers.get("X-SHA256")).toBe(sha);

    const head = await SELF.fetch("http://example.com/bookmarks", { method: "HEAD", headers: AUTH });
    expect(head.headers.get("X-SHA256")).toBe(sha);

    // Same claimed hash → dedupe 204 even though the bytes could differ.
    const second = await putSnapshot(snapshot({ roots: { v: 1 } }), { "X-SHA256": sha });
    expect(second.status).toBe(204);

    // Invalid signature values must be ignored (server hashes instead).
    const bad = await putSnapshot(snapshot({ roots: { v: 3 } }), { "X-SHA256": "zzz" });
    expect(bad.status).toBe(200);
    expect(bad.headers.get("X-SHA256")).toMatch(/^[0-9a-f]{64}$/);
    expect(bad.headers.get("X-SHA256")).not.toBe("zzz");
  });

  it("handles CORS preflight", async () => {
    const res = await SELF.fetch("http://example.com/bookmarks", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
  });
});
