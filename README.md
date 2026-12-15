# Browsersat

Self-hosted bookmark backup and sync for Chromium browsers. A Chrome (MV3) extension watches your bookmarks and pushes them to a Cloudflare Worker you own, which stores them in your private R2 bucket. Restore on any device with one click — no third-party server, no account, your data never leaves your own Cloudflare stack.

```
Extension ──HTTPS + Bearer token──▶ Cloudflare Worker ──R2 binding──▶ Private R2 bucket
```

## Features

- **Real-time backup** — bookmark change events are debounced and uploaded automatically
- **One-restore** — pull the latest snapshot from the cloud and re-align local bookmarks by GUID (only changed nodes are touched; IDs stay stable)
- **Conflict arbitration** — when both sides changed, the server timestamp decides who wins (last-write-wins)
- **History** — every real change keeps a monthly snapshot, rolling-deleted after 35 days; deleted-by-mistake bookmarks are recoverable
- **Private by design** — the R2 bucket has no public access path: no `r2.dev`, no S3 keys. The Worker (Bearer-token auth) is the only entry point
- **Free tier friendly** — one Worker + one R2 bucket; polling uses conditional requests (ETag → 304), near-zero cost

## Deploy the Worker (one click)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cuipeiyu/browsersat)

1. Click the button and sign in to Cloudflare. On first use you will be asked
   to **connect your Git account** — this is a one-time GitHub authorization
   (Cloudflare needs it to copy the repo into your account). After that, the
   repo is copied, the R2 bucket is provisioned automatically, and the Worker
   is built and deployed.
2. Set the auth token secret (generate one with `openssl rand -hex 32`):
   ```bash
   npx wrangler secret put AUTH_TOKEN
   ```
   Or set it in Dashboard → your Worker → Settings → Variables and Secrets.
3. Done. Your Worker URL is `https://<worker-name>.<your-subdomain>.workers.dev`.

Every push to the production branch of the copied repo redeploys automatically (Workers Builds). No manual resource setup is needed — the bucket is created for you. Note: using R2 requires a payment method on your Cloudflare account; the free tier is sufficient and stays free at this scale.

### Deploy from CLI instead

The CLI path does not auto-create resources, so create the bucket first:

```bash
npx wrangler r2 bucket create browsersat-data
git clone https://github.com/cuipeiyu/browsersat && cd browsersat/worker
npm install
npx wrangler deploy
npx wrangler secret put AUTH_TOKEN
```

The bucket name in `worker/wrangler.toml` defaults to `browsersat-data`; edit it if you named yours differently.

### Deploy from the Cloudflare dashboard instead

Workers & Pages → Create → Import a repository → pick your copy of this repo → Workers Builds reads `wrangler.toml` and deploys. If the bucket declared in `wrangler.toml` doesn't exist yet, create it first (one click in the R2 console or the command above).

Optional: mount the Worker on your own domain by uncommenting the `routes` block in `worker/wrangler.toml`.

## Install the extension

1. Download/clone this repo.
2. Chrome → `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the `extension/` directory.
3. Open the extension options page, fill in:
   - **Server URL** — your Worker URL (e.g. `https://browsersat.you.workers.dev`)
   - **Token** — the `AUTH_TOKEN` value you set
   - **Device name** — any label, shown in backup metadata

## How it works

| Direction | Trigger | Mechanism |
|---|---|---|
| First sync | saving a working server config | the options page checks the connection, then asks: **use cloud** (replace local), **merge** (add cloud-only bookmarks, delete nothing), or **use this browser** (replace cloud). Automatic sync stays off until you choose |
| Upload | bookmark change events (debounced) or manual | `chrome.bookmarks.getTree()` → serialize → optional gzip → SHA-256; skip upload if hash unchanged |
| Check | every 5 min via `chrome.alarms`, plus on startup | `HEAD /latest` with `If-None-Match` → `304` means cloud unchanged, almost free |
| Restore | cloud newer than local, or manual | fetch snapshot, align the local tree **by GUID** — unchanged nodes are never touched |

Conflict rule: if local and cloud hashes differ, compare the last backup time recorded by the server with the local last-modified time — newer side wins.

## R2 object layout

```
bookmarks/
├── latest.json        # always the latest, customMetadata: sha256 / device / uploadedAt
└── history/YYYY-MM/   # one snapshot per real change, rolling-deleted after 35 days
```

Retention is enforced three ways: an R2 lifecycle rule on `bookmarks/history/` (35 days), a Worker cron on the 20th of each month, and lazy cleanup by the client.

## Security

- The bucket is fully private; the Worker is the only access path, guarded by a Bearer token you set.
- All object keys are derived server-side from the `bookmarks/` prefix — a client cannot write to arbitrary keys.
- Token is sent only to your Worker over HTTPS; nothing else is collected or sent anywhere.

## Development

```bash
cd worker
npm install
npx wrangler dev        # local R2 emulation, no credentials needed
npm run test            # worker tests
```

Load the extension from `extension/` (unpacked) and point it at `http://127.0.0.1:8787`.

See [docs/protocol.md](docs/protocol.md) for the extension↔Worker API contract.

## License

MIT
