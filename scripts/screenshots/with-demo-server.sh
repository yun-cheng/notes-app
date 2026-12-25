#!/usr/bin/env bash
# Starts the local Wrangler API + Vite dev server + seeded demo database,
# runs the given command while keeping the caller's working directory, and cleans up on exit.
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <command> [args...]" >&2
  exit 1
fi

CALLER_DIR="$(pwd)"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

cd "$REPO_ROOT"
# Wrangler validates that `assets.directory` (`dist/`) exists even when Vite serves dev assets.
mkdir -p dist

API_PORT="${NOTES_API_PORT:-8788}"
WEB_PORT="${NOTES_WEB_PORT:-5191}"
export NOTES_API_PORT="$API_PORT"
export NOTES_WEB_PORT="$WEB_PORT"
WRANGLER_LOG="/tmp/wrangler-shots-${API_PORT}-$$.log"
VITE_LOG="/tmp/vite-shots-${WEB_PORT}-$$.log"

API_PID=""
WEB_PID=""

cleanup() {
  if [ -n "$API_PID" ]; then
    pkill -P "$API_PID" 2>/dev/null || true
    kill "$API_PID" 2>/dev/null || true
  fi
  if [ -n "$WEB_PID" ]; then
    pkill -P "$WEB_PID" 2>/dev/null || true
    kill "$WEB_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

start_servers() {
  cleanup
  npx wrangler dev --port "$API_PORT" --var OWNER_EMAILS:demo@demo.test --local > "$WRANGLER_LOG" 2>&1 &
  API_PID=$!
  npx vite --host 127.0.0.1 --port "$WEB_PORT" --strictPort > "$VITE_LOG" 2>&1 &
  WEB_PID=$!

  for _ in $(seq 1 60); do
    if curl -sf "http://127.0.0.1:${API_PORT}/api/config" >/dev/null && curl -sf "http://127.0.0.1:${WEB_PORT}" >/dev/null; then
      return 0
    fi
    sleep 1
  done

  if ! curl -sf "http://127.0.0.1:${API_PORT}/api/config" >/dev/null; then
    echo "Wrangler API did not become ready on :${API_PORT}:" >&2
    tail -n 80 "$WRANGLER_LOG" >&2 || true
    return 1
  fi
  if ! curl -sf "http://127.0.0.1:${WEB_PORT}" >/dev/null; then
    echo "Vite dev server did not become ready on :${WEB_PORT}:" >&2
    tail -n 80 "$VITE_LOG" >&2 || true
    return 1
  fi
}

start_servers

# Retry seeding in case local Wrangler D1 hits transient SQLITE_BUSY or ECONNRESET on busy CI runners.
SEEDED=0
for attempt in 1 2 3; do
  if npm run demo; then
    SEEDED=1
    break
  fi
  echo "npm run demo failed on attempt ${attempt}; checking servers before retry..." >&2
  sleep 3
  if ! curl -sf "http://127.0.0.1:${API_PORT}/api/config" >/dev/null || ! curl -sf "http://127.0.0.1:${WEB_PORT}" >/dev/null; then
    echo "Restarting Wrangler/Vite before retry..." >&2
    start_servers
  fi
done

if [ "$SEEDED" -ne 1 ]; then
  echo "npm run demo failed after 3 attempts. Wrangler log tail:" >&2
  tail -n 80 "$WRANGLER_LOG" >&2 || true
  exit 1
fi

# Seed cross-platform screenshot-only fixtures (Taiwan Feeds, upcoming Reminder/Scheduled, Disguised Space)
# so Web, Android, and Apple all capture identical rich states without altering baseline `npm run demo` E2E counts.
if [ "${SKIP_SCREENSHOT_EXTRAS:-0}" != "1" ]; then
  EXTRAS_SEEDED=0
  for attempt in 1 2 3; do
    if node scripts/screenshots/seed-screenshot-extras.mjs; then
      EXTRAS_SEEDED=1
      break
    fi
    echo "seed-screenshot-extras.mjs failed on attempt ${attempt}; retrying..." >&2
    sleep 2
  done
  if [ "$EXTRAS_SEEDED" -ne 1 ]; then
    echo "seed-screenshot-extras.mjs failed after 3 attempts. Wrangler log tail:" >&2
    tail -n 80 "$WRANGLER_LOG" >&2 || true
    exit 1
  fi
fi

# Warm up the native app demo session endpoint once so it is ready before tests connect.
curl -sf -X POST "http://127.0.0.1:${WEB_PORT}/api/demo-session/app" >/dev/null

cd "$CALLER_DIR"
"$@"
