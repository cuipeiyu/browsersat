// Browsersat extension background service worker.
//
// Upload path:   bookmark change events → mark local change → debounce via a
//                one-shot alarm → serialize the tree → content hash → upload
//                (server dedupes identical content).
// Poll path:     alarm every few minutes + on startup → HEAD /bookmarks with
//                If-None-Match → 304 means the cloud is unchanged (cheap).
// Arbitration:   when both sides changed since the last sync, the newer side
//                wins — local change time vs the server-recorded upload time
//                (server clock is the authority; the local clock only orders
//                our own events).
// Restore path:  fetch the latest snapshot and re-align the local tree by
//                GUID. While restoring, change events are ignored so the
//                restore itself does not trigger a re-upload loop.
//
// Content hashing: the hash is computed over the guid-stripped snapshot.
// Chrome assigns fresh guids on create, so two devices holding identical
// content carry different guid sets — hashing them would never converge.
// The uploaded snapshot still carries guids for restore alignment; the
// client sends its hash via the X-SHA256 header and the server stores it.

import { buildSnapshot, stripGuids, isUrlNode } from './lib/snapshot.js';
import { alignTree } from './lib/treediff.js';
import { sha256Hex } from './lib/util.js';
import { headLatest, fetchLatest, uploadSnapshot } from './lib/api.js';

const DEFAULTS = { serverUrl: '', token: '', device: '', gzip: true };
const DEBOUNCE_MS = 30 * 1000;
const POLL_MINUTES = 5;
const RESTORE_GUARD_MS = 5 * 60 * 1000;
// Wipe guard: an automatic upload is refused when the bookmark count collapses
// (e.g. Chrome sync wiping the local model) — that "change" is amplified into
// wiping the cloud copy otherwise. Only automatic uploads are gated; an
// explicit "Backup now" from the user always goes through.
const WIPE_RATIO = 0.5;
const WIPE_MIN_BASELINE = 20;
const UPLOAD_ALARM = 'upload';
const POLL_ALARM = 'poll';

function log(...args) {
  console.log('[browsersat]', ...args);
}

function isConfigured(cfg) {
  return !!(cfg.serverUrl && cfg.token);
}

/** Content signature: stable across devices, insensitive to guid churn. */
async function hashSnapshot(snapshot) {
  return sha256Hex(JSON.stringify(stripGuids(snapshot)));
}

/** Number of url bookmarks in a snapshot (folders excluded). */
function countUrlNodes(snapshot) {
  let count = 0;
  const walk = (node) => {
    if (isUrlNode(node)) count++;
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of Object.values(snapshot.roots)) walk(root);
  return count;
}

// ------------------------------------------------------- restore suppression
// MV3 service workers are ephemeral: a restore of a large tree may outlive
// the worker's lifetime, so the "restoring" state lives in session storage
// (survives worker restarts, dies with the browser) with an expiry so a
// crashed restore can never suppress uploads forever.

async function setRestoring(on) {
  await chrome.storage.session.set({ restoringUntil: on ? Date.now() + RESTORE_GUARD_MS : 0 });
}

async function isRestoring() {
  const { restoringUntil } = await chrome.storage.session.get({ restoringUntil: 0 });
  return Date.now() < restoringUntil;
}

// --------------------------------------------------------- first-sync gating
// Automatic sync (debounced uploads and poll arbitration) stays inert until
// the user has completed the first-sync flow in the options page. On a fresh
// machine the first automatic sync would otherwise silently delete local
// bookmarks (cloud wins) or silently overwrite the cloud (local wins) —
// exactly the decision that must be left to the user.

async function isInitialSyncDone() {
  const { initialSyncDone } = await chrome.storage.local.get({ initialSyncDone: false });
  return initialSyncDone;
}

/** Count url nodes in the live tree (folders excluded). */
async function countBookmarks() {
  const [tree] = await chrome.bookmarks.getTree();
  let count = 0;
  const walk = (node) => {
    if (typeof node.url === 'string' && node.url) count++;
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of tree.children ?? []) walk(child);
  return count;
}

/**
 * Lightweight connectivity/auth probe used by the popup on open.
 * 200/304/404 all mean "server reachable and token accepted" (404 just
 * means the cloud is still empty); anything else is an error to show.
 */
async function pingNow() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, reason: 'not-configured' };
  try {
    const meta = await headLatest(cfg);
    if (meta.status === 200 || meta.status === 304 || meta.status === 404) {
      return { ok: true, status: meta.status };
    }
    if (meta.status === 401 || meta.status === 403) {
      return { ok: false, error: `Unauthorized (${meta.status})` };
    }
    return { ok: false, error: `Server returned ${meta.status}${meta.error ? `: ${meta.error}` : ''}` };
  } catch (e) {
    return { ok: false, error: `Cannot reach server: ${e.message || e}` };
  }
}

/**
 * Verify the server config works and report what is on both sides.
 * Used by the options page to present the first-sync choices.
 */
export async function checkConnection() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, error: 'Server URL and token are required' };
  let localCount = 0;
  try {
    localCount = await countBookmarks();
  } catch {
    // bookmarks API unavailable — irrelevant for a connection check
  }
  try {
    const meta = await headLatest(cfg);
    if (meta.status === 404) return { ok: true, cloud: 'empty', localCount };
    if (meta.status === 200) {
      return { ok: true, cloud: 'has-data', uploadedAt: meta.uploadedAt, device: meta.device, localCount };
    }
    if (meta.status === 401 || meta.status === 403) {
      return { ok: false, error: `Unauthorized (${meta.status}) — check the token` };
    }
    return { ok: false, error: `Server returned ${meta.status}${meta.error ? `: ${meta.error}` : ''}` };
  } catch (e) {
    return { ok: false, error: `Cannot reach server: ${e.message || e}` };
  }
}

/**
 * Execute the user's first-sync decision.
 *   cloud → pull the cloud snapshot over the local tree (local-only bookmarks are removed)
 *   merge → add cloud-only bookmarks into the local tree (nothing deleted), then upload the union
 *   local → upload the local tree, replacing whatever the cloud holds
 * Marks initial sync done so automatic sync takes over afterwards.
 */
export async function firstSync(mode) {
  if (!['cloud', 'merge', 'local'].includes(mode)) {
    return { ok: false, error: `unknown mode: ${mode}` };
  }
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, reason: 'not-configured' };

  let result;
  if (mode === 'local') {
    result = await uploadNow(true);
  } else if (mode === 'cloud') {
    result = await restoreNow();
  } else {
    // merge: align with prune disabled → local-only nodes survive
    const { snapshot } = await fetchLatest(cfg);
    await setRestoring(true);
    let ops;
    try {
      ops = await alignTree(snapshot.roots, { prune: false });
    } finally {
      await setRestoring(false);
    }
    result = { ok: true, ops, upload: await uploadNow(true) };
  }

  if (result.ok !== false) {
    await chrome.storage.local.set({ initialSyncDone: true });
  }
  return { mode, ...result };
}

// ------------------------------------------------------------ upload path

const EVENT_NAMES = [
  'onCreated',
  'onRemoved',
  'onChanged',
  'onMoved',
  'onChildrenReordered',
  'onImportEnded',
];

for (const name of EVENT_NAMES) {
  try {
    chrome.bookmarks[name].addListener(() => onLocalChange());
  } catch {
    // Event not available in this Chrome version — skip.
  }
}

async function onLocalChange() {
  if (await isRestoring()) return;
  chrome.storage.local.set({ lastLocalChange: Date.now() });
  scheduleUpload();
}

/** Reset the one-shot debounce alarm. MV3 service workers are ephemeral, so
 *  a plain setTimeout cannot be trusted to survive; alarms can. */
function scheduleUpload() {
  chrome.alarms.create(UPLOAD_ALARM, { when: Date.now() + DEBOUNCE_MS });
}

/** Serialize the tree and upload it. Skips when the content hash matches what
 *  the server already has (the server re-checks, so force skips only the
 *  client-side shortcut). */
export async function uploadNow(force = false) {
  if (!force && (await isRestoring())) return { ok: false, reason: 'restoring' };
  if (!force && !(await isInitialSyncDone())) return { ok: false, reason: 'initial-sync-pending' };
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, reason: 'not-configured' };

  const snapshot = await buildSnapshot();
  const sha = await hashSnapshot(snapshot);
  const { lastSyncedSha, lastNodeCount } = await chrome.storage.local.get({
    lastSyncedSha: '',
    lastNodeCount: 0,
  });
  if (!force && sha === lastSyncedSha) {
    await chrome.storage.local.set({ lastSyncAt: Date.now() });
    return { ok: true, skipped: true, sha };
  }

  // Wipe guard: refuse automatic uploads that would replace a substantial
  // cloud copy with a fraction of it. The user confirms via "Backup now".
  const count = countUrlNodes(snapshot);
  if (!force && lastNodeCount >= WIPE_MIN_BASELINE && count < lastNodeCount * WIPE_RATIO) {
    await chrome.storage.local.set({
      wipeBlocked: { at: Date.now(), lastNodeCount, count },
    });
    log('automatic upload blocked: bookmark count dropped', lastNodeCount, '->', count);
    return { ok: false, reason: 'wipe-guard', lastNodeCount, count };
  }

  const res = await uploadSnapshot(cfg, snapshot, sha);
  await chrome.storage.local.set({
    lastSyncedSha: res.sha256 || sha,
    lastSyncAt: Date.now(),
    lastNodeCount: count,
    wipeBlocked: null,
  });
  log('uploaded', res.status, res.sha256);
  return { ok: true, status: res.status, sha: res.sha256 };
}

// ------------------------------------------------------------ poll + restore

/** Compare cloud and local state; upload or restore depending on who is newer. */
async function pollNow() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, reason: 'not-configured' };
  if (!(await isInitialSyncDone())) return { ok: false, reason: 'initial-sync-pending' };
  if (await isRestoring()) return { ok: false, reason: 'restoring' };

  const meta = await headLatest(cfg);
  if (meta.status === 304) return { ok: true, unchanged: true };
  if (meta.status === 404) return uploadNow(); // empty cloud: seed it

  const snapshot = await buildSnapshot();
  const localSha = await hashSnapshot(snapshot);
  if (meta.sha256 === localSha) {
    // Already identical: remember the cloud hash so future HEADs can 304.
    await chrome.storage.local.set({ lastSyncedSha: meta.sha256, lastSyncAt: Date.now() });
    return { ok: true, unchanged: true };
  }

  const { lastSyncedSha } = await chrome.storage.local.get({ lastSyncedSha: '' });
  if (meta.sha256 === lastSyncedSha) {
    // Cloud matches what we last pushed → only the local side changed.
    return uploadNow();
  }

  // Both sides changed. Arbitrate: newer wins.
  const { lastLocalChange } = await chrome.storage.local.get({ lastLocalChange: 0 });
  const cloudTime = Date.parse(meta.uploadedAt || '') || 0;
  if (lastLocalChange > cloudTime) {
    return uploadNow();
  }
  return restoreNow();
}

/** Pull the latest snapshot and re-align the local tree by GUID. */
export async function restoreNow() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!isConfigured(cfg)) return { ok: false, reason: 'not-configured' };

  const { snapshot } = await fetchLatest(cfg);
  await setRestoring(true);
  try {
    const ops = await alignTree(snapshot.roots);
    const sha = await hashSnapshot(snapshot);
    await chrome.storage.local.set({
      lastSyncedSha: sha,
      lastSyncAt: Date.now(),
      lastLocalChange: Date.now(),
      lastNodeCount: countUrlNodes(snapshot),
      wipeBlocked: null,
    });
    log('restored', ops);
    return { ok: true, ops };
  } finally {
    await setRestoring(false);
  }
}

// ------------------------------------------------------------ lifecycle

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPLOAD_ALARM) {
    uploadNow().catch((e) => log('upload failed', e));
  } else if (alarm.name === POLL_ALARM) {
    pollNow().catch((e) => log('poll failed', e));
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
  pollNow().catch((e) => log('startup poll failed', e));
});

// ------------------------------------------------------------ popup messages

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'status') {
      const cfg = await chrome.storage.local.get({
        ...DEFAULTS,
        lastSyncAt: 0,
        lastSyncedSha: '',
        lastLocalChange: 0,
        wipeBlocked: null,
      });
      const poll = await chrome.alarms.get(POLL_ALARM);
      sendResponse({
        configured: isConfigured(cfg),
        serverUrl: cfg.serverUrl,
        gzip: cfg.gzip,
        lastSyncAt: cfg.lastSyncAt,
        lastSyncedSha: cfg.lastSyncedSha,
        lastLocalChange: cfg.lastLocalChange,
        restoring: await isRestoring(),
        nextPollAt: poll ? poll.scheduledTime : null,
        wipeBlocked: cfg.wipeBlocked,
      });
    } else if (msg.type === 'backup') {
      sendResponse(await uploadNow(true).catch((e) => ({ ok: false, error: String(e) })));
    } else if (msg.type === 'restore') {
      sendResponse(await restoreNow().catch((e) => ({ ok: false, error: String(e) })));
    } else if (msg.type === 'check') {
      sendResponse(await checkConnection().catch((e) => ({ ok: false, error: String(e) })));
    } else if (msg.type === 'ping') {
      sendResponse(await pingNow().catch((e) => ({ ok: false, error: String(e) })));
    } else if (msg.type === 'firstSync') {
      sendResponse(await firstSync(msg.mode).catch((e) => ({ ok: false, error: String(e) })));
    }
  })();
  return true; // async sendResponse
});
