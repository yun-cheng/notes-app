# Monitoring, Analytics & Crash Reporting

Notes App ships with privacy-first, metadata-only observability across **Cloudflare Workers**, **Web / PWA**, **Android**, **macOS**, and **iOS**.

## Privacy Contract

Telemetry is strictly metadata-only:
- **Never collected:** note text, titles, search terms, space names, tags, attachment contents, emails, raw entity IDs, or MCP tool arguments.
- **Collected:** 14 fixed allowlisted product event names (`src/domain/telemetry.ts`), parameterized route templates (`/journal`, `/vault/:id`, `/settings`, etc.), scrubbed error names/messages, aggregate daily counts, slow API routes (`>= 1s`), and background cron job statuses.
- **User control:** every client (Web, Android, macOS, iOS) has an on-device **Share anonymous diagnostics** toggle under **Settings → Privacy and security**.

## Owner Dashboard (`/admin`)

Accounts listed in the Cloudflare Worker secret `OWNER_EMAILS` see **Monitoring & health** in Settings and can open `/admin`:
- **Active users:** DAU / WAU / MAU + daily unlinkable active-user trend.
- **Product analytics & Client crashes:** filterable by time window (`7d / 14d / 30d`) and platform (`All / web / pwa / android / ios / macos`).
- **MCP activity:** calls, error rate, latency by tool and AI client.
- **Server errors, Slow API routes (`>= 1s`), and Background jobs & queues.**
- **Proactive alerts:** threshold summary, cooldown status, and a one-click **Send test alert** button.

- **Developer feature flags:** turn one feature off for everyone, in apps already installed too (within five minutes).
- **Paused app versions:** stop a release that does harm. Pick the app, its first and last bad versions (as the releases name them, like `2026.12.29.2`) and say what was wrong, in words for the people using it. Within a minute the server takes no changes from those versions, Telegram included, and each asks to be updated; what's written meanwhile stays on the device and goes up after. **Let go** undoes it, from a paused version too.

What to do when something has gone wrong is in [recovery.md](recovery.md).

All daily rollup tables are automatically pruned after 90 days in `server/cleanup.ts`.

## Proactive Alerts (Owner’s Reports Space)

Every 5 minutes (after operational crons finish), `checkMonitoringAlerts` checks for:
- **Server 5xx spike:** `>= 10` errors in the last 24h.
- **Client crash spike:** `>= 10` client crashes/errors across all platforms in the last 24h.
- **Cron failure:** any scheduled Worker job whose latest run failed.

Alerts are posted as metadata-only todos directly into the owner’s **Reports** space (triggering normal unread badges and push notifications) with:
- A **6-hour cooldown** per alert type.
- **2× escalation re-alerting** (at most once per 30 minutes) for error/crash spikes only — never for stuck scheduled crons.
- Automatic cooldown reset when a failing cron recovers to `ok`.

## Optional PostHog & Sentry Forwarding

Set these Cloudflare Worker environment variables (no rebuild required; served via `/api/config`):
- `POSTHOG_KEY` (and optional `POSTHOG_HOST`, default `https://us.i.posthog.com`) — cookieless forwarding (`$process_person_profile: false`), no autocapture or session replay.
- `SENTRY_DSN` — errors-only Envelope API forwarding across Web, Android, macOS, and iOS (zero heavy client SDKs).

## Optional CI Crash Symbolication

Release workflows automatically archive **Android R8 mapping files** and **macOS `.dSYM` bundles** as 30-day workflow artifacts. To also auto-upload Web source maps, Android mappings, and macOS dSYMs to Sentry during CI:
1. Add GitHub Actions secret: `SENTRY_AUTH_TOKEN` (project write / release scope).
2. Add GitHub Actions repository variables: `SENTRY_ORG` and `SENTRY_PROJECT`.

All upload steps are optional and non-blocking so builds stay green even when Sentry CI credentials are not set.
