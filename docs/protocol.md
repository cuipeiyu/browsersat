# Browsersat Protocol Contract

The extension (`extension/`) and the Worker (`worker/`) communicate over one
HTTPS resource. This document is the functional contract between the two sides.

## Transport & Auth

- Endpoint: `https://<worker>/bookmarks` — one fixed path, three verbs.
- Auth: every request carries `Authorization: Bearer <AUTH_TOKEN>`.
  The Worker compares SHA-256 digests of the header value, so no length
  information leaks.
- `X-Device` header: free-form device label, stored in object metadata.
- CORS: the Worker answers `OPTIONS` preflight and returns permissive
  `Access-Control-Allow-*` headers (the API is token-guarded and carries no
  cookies, so this is safe and frees users from manifest host permissions).
- Content encoding: uploads may be gzip (`Content-Type: application/gzip`);
  the Worker detects the magic bytes and decompresses transparently. GET
  responses are served back in whatever encoding was uploaded.

## Snapshot Format

```jsonc
{
  "roots": {
    "1": { "guid": "...", "title": "Bookmarks bar", "children": [ /* nodes */ ] },
    "2": { "guid": "...", "title": "Other bookmarks", "children": [ /* nodes */ ] },
    "3": { "guid": "...", "title": "Mobile bookmarks", "children": [ /* nodes */ ] }
  }
}
```

- Root ids are Chrome's well-known root folder ids (`1` bar, `2` other,
  `3` mobile).
- Node: `{ guid, title, url?, children? }` — children appear in display order.
  Folder nodes have `children`; url nodes have `url` and no `children`.
- `guid` is the node identity used for alignment on restore. `dateAdded` is
  intentionally omitted (the bookmarks API cannot set it).
- **Content signature**: clients hash the snapshot with guids stripped
  (`SHA-256(JSON.stringify({roots: <guid-free tree>}))`). Chrome assigns fresh
  guids on create and they cannot be set, so two devices with identical
  content carry different guid sets — hashing the full snapshot would never
  converge. PUT therefore sends the client-computed hash in the `X-SHA256`
  header; the server stores and echoes it (bare clients without the header
  get a server-computed body hash instead).

## Operations

### HEAD /bookmarks — cheap cloud check

Request may carry `If-None-Match: "<sha256>"`.

| Response | Meaning |
|---|---|
| `304` | cloud content hash equals the client hash — nothing changed |
| `200` | headers `X-SHA256`, `X-Device`, `X-Uploaded-At`, `ETag` describe the latest snapshot |
| `404` | cloud is empty (nothing uploaded yet) |

The 304 comparison uses the **content hash**, not the raw ETag (the raw ETag
fingerprints the compressed bytes, which is not stable across devices).

### GET /bookmarks — download latest

`200` with the snapshot body, or `404` when the cloud is empty.

### PUT /bookmarks — upload snapshot

Body: snapshot JSON, optionally gzipped. Server-side behavior:

| Condition | Response |
|---|---|
| content hash equals current latest | `204` (dedupe, nothing written) |
| real change | `200` `{ ok, sha256, history_key }` |
| body invalid (not gzip/JSON, missing `roots`) | `400` |
| body over 20 MB | `413` |

`sha256` above is the client's `X-SHA256` header when present and
well-formed (64 hex chars), otherwise the server-computed hash of the
decompressed body.

A real change writes two objects:

```
bookmarks/latest.json                 customMetadata: {sha256, device, uploadedAt}
bookmarks/history/YYYY-MM/<ts>.json   same metadata, key derived from server time
```

`uploadedAt` always comes from the Worker's server clock — client clocks are
never trusted for arbitration.

## Client Sync Logic

State kept in `chrome.storage.local`:

| Key | Meaning |
|---|---|
| `lastSyncedSha` | content hash of the last known-equal state (local == cloud) |
| `lastSyncAt` | timestamp of the last successful sync |
| `lastLocalChange` | local clock timestamp of the last observed bookmark event |
| `initialSyncDone` | set once the user completed the first-sync choice |

## First Sync

Automatic sync (debounced uploads and poll arbitration) stays **inert** until
`initialSyncDone` is set. This is deliberate: on a browser that already holds
bookmarks, the first automatic sync would otherwise silently destroy one side
(cloud-wins deletes local-only bookmarks; local-wins overwrites the cloud).
Instead, after the user saves a working server config, the options page:

1. verifies the connection with `HEAD /bookmarks` and reports the cloud state
   (empty, or last uploaded by which device at what time) plus the local
   bookmark count;
2. if the cloud is empty, seeds it with the local tree (the only sensible
   action);
3. otherwise asks the user to pick exactly one:

| Choice | Effect |
|---|---|
| **Use cloud** | GUID-align the local tree to the cloud snapshot *with pruning* — local-only bookmarks are deleted |
| **Merge** | GUID-align *without pruning* — cloud-only bookmarks are added, nothing is deleted, then the union is uploaded |
| **Use this browser** | Upload the local tree, replacing the cloud snapshot (the previous snapshot remains in history) |

Explicit choices, including the destructive ones, always run to completion and
set `initialSyncDone`; normal (arbitrated) sync takes over afterwards.

Triggers:

- **Upload**: any bookmark change event (`onCreated` / `onRemoved` /
  `onChanged` / `onMoved` / `onChildrenReordered` / `onImportEnded`) resets a
  30 s one-shot alarm (MV3-safe debounce) → serialize → hash → upload.
  Identical hashes are skipped client-side and re-checked server-side.
- **Poll**: alarm every 5 minutes + on startup → `HEAD` with
  `If-None-Match: lastSyncedSha`.
- **Manual**: popup buttons → forced backup / forced restore.

Decision table for a poll where cloud differs from local:

| Situation | Action |
|---|---|
| cloud hash == local hash | record hash, done (converged) |
| cloud hash == lastSyncedSha | only local changed → upload |
| both changed, local newer | upload (overwrite cloud) |
| both changed, cloud newer | restore (overwrite local) |

"Newer" = `lastLocalChange` vs the server's `X-Uploaded-At`.

## Restore (GUID alignment)

The local tree is re-aligned to the snapshot node by node, keyed by `guid`:

1. Per folder: remove children whose guid has **no home anywhere** in the
   wanted tree (global check — this keeps cross-folder moves lossless).
2. Walk the wanted children in order: update title/url when different, move
   when out of position, create when missing. Each step re-reads the live
   child list, so the children before the current index are always correct.
3. Roots themselves are fixed containers — never moved or deleted.

Untouched nodes keep their identity, which keeps GUIDs stable and makes the
next diff small. During a restore, change events are suppressed so the
restore does not feed back into an upload.

## Retention

History rolls over three ways (any one is sufficient; they back each other up):

1. Optional R2 lifecycle rule on `bookmarks/history/` (35 days) —
   `npx wrangler r2 bucket lifecycle add browsersat-data --prefix bookmarks/history/ --expire-days 35`
2. Worker cron `0 0 20 * *` (monthly, UTC): deletes the previous month.
3. Lazy cleanup: after the 20th, the first upload also wipes the previous
   month (idempotent).
