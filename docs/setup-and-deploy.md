# Setup, Integrations & Deployment

Detailed local development, third-party integration keys, demo data, and Cloudflare deployment instructions.

## Local Development

Requires **Node.js 22+**.

```bash
npm install
npm run db:migrate:local
npm run build
npm run dev:api
```

In a second terminal, start the Vite frontend:

```bash
npm run dev
```

- **Web dev server:** http://localhost:5191 (proxies `/api` to Wrangler; tab shows **Notes Dev** with an amber icon)
- **Local Worker API:** http://localhost:8788 (also serves `dist/` after `npm run build`)

### Running in `tmux`

Keep both processes running in the background:

```bash
tmux new-session -d -s notes-app -n api 'npm run dev:api' \; new-window -n web 'npm run dev'
```

Use `tmux attach -t notes-app` to inspect logs and `tmux kill-session -t notes-app` to stop both.

### Testing PWA / Offline Behavior

Service workers and Web Push notifications only run in production builds:

```bash
npm run build
npm run preview
```

Installing the PWA on a phone requires HTTPS.

---

## Local Demo Account (`npm run demo`)

Try the full app locally without Google sign-in by seeding the local D1 database:

```bash
npm run demo
```

Then open **http://localhost:5191/demo** (or **http://localhost:5191/demo/sam** to view the shared spaces from a second user's perspective).

- **Red `Demo` badge:** Appears next to every page title so demo data is never confused with a real account. `/demo` exists only in the dev server, never in production builds.
- **Demo PIN:** `1234` (used for the encrypted **Diary**, PIN-locked **Health**, and shared E2EE spaces).
- **Safe to re-run:** Re-running `npm run demo` resets sample dates to today and removes obsolete seed items while preserving any spaces, notes, or todos you created manually.
- **Native dev builds:** Apple (`Notes Dev`) and Android (`Notes Dev` / `Notes Bench`) pointed at `-server http://localhost:5191` offer **Use the demo account** and **Sam's account** right on the sign-in screen (with separate sessions from the browser).

### What the Demo Seeds

- **Feature showcase (`scripts/demoData.ts`):** Rich notes and todos (all statuses, start/due dates, repeats, Waiting, checklists, code blocks, hidden spoilers, multi-page cards, templates, flashcard stacks, link previews, emoji reactions, colored/grouped/multi-space tags, comments, version history, drafts, public share link, view-only note, and AI read access).
- **Media samples (`scripts/demoPhotos/`, `scripts/demoFiles/`):** Photos of every aspect ratio (portrait, landscape, square, 9:16, panorama), pure media collages, videos, voice notes, and PDF/CSV/text attachments served locally by Vite. Regenerate assets with `node scripts/demoPhotos/draw.mjs` or `node scripts/demoFiles/make.mjs`.
- **Shared chat spaces & locks:** Shared spaces with Sam (**Family**, **Work**, **Book club** viewer-only, **Neighbours** with slow mode/pins/events, **School news** broadcast mode), PIN-locked shared spaces (**Health**, **Surprise party**), and shared E2EE spaces (**Just us** unlocked, **Gift ideas** awaiting key-code approval).
- **Scale dataset (`scripts/demoHistory.ts`):** ~10,000 deterministic entries spanning 12 years across 8 spaces (~2,000 photos, ~87 videos, ~814 links, ~332 files, 150 Trash items) for realistic performance testing.

---

## Third-Party Integrations & Secrets

Local server secrets live in `.dev.vars` (gitignored); production secrets are set with `npx wrangler secret put <NAME>`.

### 1. Google Sign-In, Google Drive & Google Photos Picker
- Set `GOOGLE_CLIENT_ID` in `wrangler.jsonc` and authorize `http://localhost:5191` as an origin in Google Cloud Console.
- For Google Drive attachment storage and the Google Photos Picker (`photospicker.mediaitems.readonly`), also set `GOOGLE_CLIENT_SECRET` (`.dev.vars` locally, `wrangler secret put` in prod) and enable the **Google Photos Picker API** in Google Cloud Console.
- Privacy policy page lives at `public/privacy.html` (linked from the sign-in and Google OAuth consent screens).

### 2. Web Push Reminders & Chat Notifications (VAPID)
Generate a VAPID key pair (printed to stdout only):

```bash
node scripts/vapid-keys.mjs
```

Add `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` to `.dev.vars` locally, or set them in production:

```bash
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
```

Keep the private key out of git.

### 3. Live Telegram Integration
Telegram live sync runs directly in the browser/device against Telegram's servers (never proxied through `notes-app`'s backend).

1. Create a Web application at https://my.telegram.org/apps to obtain an `api_id` and `api_hash`.
2. Run `sh scripts/telegram-keys.sh` to write `VITE_TELEGRAM_API_ID` and `VITE_TELEGRAM_API_HASH` into `.env.local` (gitignored).
3. For production, add both as GitHub repository secrets (`VITE_TELEGRAM_API_ID`, `VITE_TELEGRAM_API_HASH`) — used by `web-release.yml`, `android-release.yml`, and `mac-release.yml`.

### 4. Live Notion Sync
- Works out of the box with a personal Notion integration token (`ntn_...`).
- Optionally supports Notion OAuth when `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET` are configured.

### 5. In-App Feedback & Reports (plus MCP access)
- Set `OWNER_EMAILS` (comma-separated) via `npx wrangler secret put OWNER_EMAILS`. Locally, `npm run dev:api` defaults to `demo@demo.test`.
- Submitted user reports land in the owner's **Reports** space; replying notifies the reporter and ticking a report resolves it.
- To let an AI coding agent read reports (isolated from user notes), register the reports-only MCP endpoint:
  ```bash
  claude mcp add --transport http notes-reports https://<your-app>/api/mcp/reports
  ```
  Then approve it in the browser via `/mcp`.

### 6. Monitoring, Product Analytics & Crash Reporting
- **Built-in (zero external keys):** Cloudflare Workers Observability (`wrangler.jsonc`) captures per-route CPU/traces and structured JSON logs; `/admin` (linked under **Settings → Monitoring & health** for `OWNER_EMAILS` accounts) displays DAU/WAU/MAU, MCP tool telemetry, anonymous page views & feature usage, server 5xx rollups, and scrubbed frontend crashes (90-day retention).
- **Optional PostHog (cookieless explicit events only):** Set `POSTHOG_KEY` (and optionally `POSTHOG_HOST`, defaulting to `https://us.i.posthog.com`) in Cloudflare Worker variables. Never uses autocapture or session replay.
- **Optional Sentry (errors-only, no replay):** Set `SENTRY_DSN` in Cloudflare Worker variables to forward scrubbed frontend crashes via Sentry's lightweight Envelope API.
- **Optional Cloudflare Web Analytics:** Enable directly in the Cloudflare Dashboard for cookieless page views and Core Web Vitals.
- Users can opt out of anonymous usage & crash reporting anytime under **Settings → Privacy and security**.

---

## Deployment (Cloudflare Workers + D1)

- **Automatic deploys (GitHub Actions):** Pushing Web, Worker, or D1 migration changes to `main` triggers [`.github/workflows/web-release.yml`](../.github/workflows/web-release.yml), which computes the date-based release version (`YYYY.MM.DD[.N]`, matching Android and Mac), runs `npm run check` with `APP_VERSION`, runs `npm run release` (applies remote D1 migrations and deploys the Worker + static assets), and pushes a `web-v<version>` git tag.
  - Required GitHub Actions secret: `CLOUDFLARE_API_TOKEN` (Cloudflare API token with **Workers Scripts: Edit** and **D1: Edit** permissions).
  - Optional GitHub Actions secret: `CLOUDFLARE_ACCOUNT_ID` (required if the token can access more than one Cloudflare account).
  - Disable **Cloudflare Workers Builds** automatic git builds in the Cloudflare dashboard so Cloudflare and GitHub Actions do not both deploy on every push to `main`.
- **Undoing a release, or taking the database back:** see [recovery.md](recovery.md). Each version on Cloudflare is tagged with its release, like `web-v2026.12.30.2`.
- **Manual deploy:** Run `npx wrangler login` once, then `npm run deploy`.

## Testing & Verification Commands

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript type check (`tsc --noEmit`) |
| `npm test` | Vitest unit & headless server integration tests |
| `npm run check` | Full CI check: `npm test && npm run build` |
| `npm run e2e` | Playwright browser E2E suites (`e2e/`) against local Wrangler + Vite |
| `npm run e2e:prod` | Production PWA offline E2E suite (`e2e-prod/`) |
| `npm run db:migrate:local` | Apply pending D1 migrations to local `.wrangler` DB |
| `npm run db:migrate:remote` | Apply pending D1 migrations to production D1 |
| `npm run icons` | Regenerate PWA icons from `public/icon.svg` |
