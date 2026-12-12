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
npm run dev:api -- --local > /tmp/wrangler-shots.log 2>&1 &
API_PID=$!
npm run dev -- --host 127.0.0.1 > /tmp/vite-shots.log 2>&1 &
WEB_PID=$!

cleanup() {
  kill "$API_PID" "$WEB_PID" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 45); do
  if curl -sf http://127.0.0.1:8788/api/config >/dev/null && curl -sf http://127.0.0.1:5191 >/dev/null; then
    break
  fi
  sleep 1
done

if ! curl -sf http://127.0.0.1:8788/api/config >/dev/null; then
  echo "Wrangler API did not become ready on :8788:" >&2
  cat /tmp/wrangler-shots.log >&2
  exit 1
fi

if ! curl -sf http://127.0.0.1:5191 >/dev/null; then
  echo "Vite dev server did not become ready on :5191:" >&2
  cat /tmp/vite-shots.log >&2
  exit 1
fi

# Retry once in case local Wrangler D1 hits a transient SQLITE_BUSY while booting.
npm run demo || (sleep 2 && npm run demo)

# Warm up the native app demo session endpoint once so it is ready before tests connect.
curl -sf -X POST http://127.0.0.1:5191/api/demo-session/app >/dev/null

cd "$CALLER_DIR"
"$@"
