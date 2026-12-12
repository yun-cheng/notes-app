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

API_PID=""
WEB_PID=""

cleanup() {
  [ -n "$API_PID" ] && kill "$API_PID" 2>/dev/null || true
  [ -n "$WEB_PID" ] && kill "$WEB_PID" 2>/dev/null || true
}
trap cleanup EXIT

start_servers() {
  cleanup
  npm run dev:api -- --local > /tmp/wrangler-shots.log 2>&1 &
  API_PID=$!
  npm run dev -- --host 127.0.0.1 > /tmp/vite-shots.log 2>&1 &
  WEB_PID=$!

  for _ in $(seq 1 60); do
    if curl -sf http://127.0.0.1:8788/api/config >/dev/null && curl -sf http://127.0.0.1:5191 >/dev/null; then
      return 0
    fi
    sleep 1
  done

  if ! curl -sf http://127.0.0.1:8788/api/config >/dev/null; then
    echo "Wrangler API did not become ready on :8788:" >&2
    tail -n 80 /tmp/wrangler-shots.log >&2 || true
    return 1
  fi
  if ! curl -sf http://127.0.0.1:5191 >/dev/null; then
    echo "Vite dev server did not become ready on :5191:" >&2
    tail -n 80 /tmp/vite-shots.log >&2 || true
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
  if ! curl -sf http://127.0.0.1:8788/api/config >/dev/null || ! curl -sf http://127.0.0.1:5191 >/dev/null; then
    echo "Restarting Wrangler/Vite before retry..." >&2
    start_servers
  fi
done

if [ "$SEEDED" -ne 1 ]; then
  echo "npm run demo failed after 3 attempts. Wrangler log tail:" >&2
  tail -n 80 /tmp/wrangler-shots.log >&2 || true
  exit 1
fi

# Warm up the native app demo session endpoint once so it is ready before tests connect.
curl -sf -X POST http://127.0.0.1:5191/api/demo-session/app >/dev/null

cd "$CALLER_DIR"
"$@"
