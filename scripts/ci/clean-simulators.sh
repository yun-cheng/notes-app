#!/bin/sh
# After a job on the owner's Mac: shuts the runner's simulators down and wipes them back to empty, and drops test
# result bundles over two days old. Each test run installs the app with the demo's photos and videos and records
# screenshots and videos into the simulator; kept, they grew by about 10 GB a day. A wiped simulator boots fresh
# next time, which costs well under a minute. Does nothing on GitHub's machines, which start clean every time.
set -u
[ "${RUNNER_ENVIRONMENT:-}" = self-hosted ] || exit 0
xcrun simctl shutdown all 2>/dev/null || true
xcrun simctl delete unavailable 2>/dev/null || true
xcrun simctl erase all 2>/dev/null || true
find "$HOME/ci-cache" -name '*.xcresult' -maxdepth 5 -mtime +2 -prune -exec rm -rf {} + 2>/dev/null || true
df -h "$HOME" | tail -1
