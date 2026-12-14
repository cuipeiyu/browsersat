// Shared byte-level helpers: hashing and optional gzip compression.

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Encode a string to UTF-8 bytes, optionally gzip-compressing it. */
export async function encodeBody(text, compress) {
  const bytes = new TextEncoder().encode(text);
  if (!compress) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decode a response body, transparently decompressing gzip (magic 1f 8b). */
export async function decodeBody(response) {
  const buf = new Uint8Array(await response.arrayBuffer());
  const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (!isGzip) return new TextDecoder().decode(buf);
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new TextDecoder().decode(await new Response(stream).arrayBuffer());
}
