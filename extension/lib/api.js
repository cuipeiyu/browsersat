// HTTP client for the Browsersat Worker API (single resource: /bookmarks).

import { decodeBody, encodeBody } from './util.js';

function endpoint(cfg) {
  return cfg.serverUrl.replace(/\/+$/, '') + '/bookmarks';
}

function headers(cfg, extra = {}) {
  return {
    Authorization: `Bearer ${cfg.token}`,
    'X-Device': cfg.device || 'unknown',
    ...extra,
  };
}

/**
 * HEAD /bookmarks — metadata of the latest snapshot.
 * Returns { status, sha256, uploadedAt, etag }.
 */
export async function headLatest(cfg) {
  const knownSha = await getKnownSha();
  const extra = knownSha ? { 'If-None-Match': `"${knownSha}"` } : {};
  const res = await fetch(endpoint(cfg), { method: 'HEAD', headers: headers(cfg, extra) });
  if (res.status === 304) return { status: 304 };
  if (res.status === 404) return { status: 404 };
  if (!res.ok) return { status: res.status, error: await safeError(res) };
  return {
    status: 200,
    sha256: res.headers.get('X-SHA256') || null,
    uploadedAt: res.headers.get('X-Uploaded-At') || null,
    device: res.headers.get('X-Device') || null,
    etag: res.headers.get('ETag') || null,
  };
}

/** GET /bookmarks — returns the latest snapshot object. */
export async function fetchLatest(cfg) {
  const res = await fetch(endpoint(cfg), { method: 'GET', headers: headers(cfg) });
  if (!res.ok) throw new Error(`GET failed (${res.status}): ${await safeError(res)}`);
  const text = await decodeBody(res);
  const snapshot = JSON.parse(text);
  return { snapshot };
}

/**
 * PUT /bookmarks — upload a snapshot object.
 * `sha` is the client-computed content signature (guid-stripped), sent as the
 * X-SHA256 header; the server stores and echoes it so hash comparisons stay
 * consistent across devices.
 * Returns { status: 200|204, sha256, uploadedAt }.
 */
export async function uploadSnapshot(cfg, snapshot, sha) {
  const json = JSON.stringify(snapshot);
  const body = await encodeBody(json, !!cfg.gzip);
  const extra = {
    'X-SHA256': sha,
    ...(cfg.gzip
      ? { 'Content-Type': 'application/gzip' }
      : { 'Content-Type': 'application/json' }),
  };
  const res = await fetch(endpoint(cfg), { method: 'PUT', headers: headers(cfg, extra), body });
  if (!res.ok && res.status !== 204) {
    throw new Error(`PUT failed (${res.status}): ${await safeError(res)}`);
  }
  return { status: res.status, sha256: res.headers.get('X-SHA256') || sha, uploadedAt: res.headers.get('X-Uploaded-At') };
}

async function getKnownSha() {
  const state = await chrome.storage.local.get({ lastSyncedSha: '' });
  return state.lastSyncedSha || null;
}

async function safeError(res) {
  try {
    const t = await res.text();
    return t.slice(0, 200);
  } catch {
    return 'no body';
  }
}
