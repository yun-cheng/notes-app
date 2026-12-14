#!/usr/bin/env bash
# Records Apple Simulator interaction flow videos using `xcrun simctl io <udid> recordVideo`
# while driving each flow in `ScreenshotCaptureTests/testCaptureVideoFlows`.
#
# Expected env vars:
#   SIM_ID, SHOT_OUT, SHOT_VARIANT, CAPTURE_VIDEOS, CACHE
set -euo pipefail

if [ -z "${CAPTURE_VIDEOS:-}" ]; then
  exit 0
fi

DEST_DIR="$SHOT_OUT/${SHOT_VARIANT}-light"
export DEST_DIR
mkdir -p "$DEST_DIR"

# Start the local demo server once for the entire flow batch instead of restarting Wrangler per flow.
NOTES_API_PORT=18788 NOTES_WEB_PORT=15191 bash ../scripts/screenshots/with-demo-server.sh bash -c '
  set -euo pipefail
  IFS="," read -ra FLOWS <<< "$CAPTURE_VIDEOS"
  for FLOW_ID in "${FLOWS[@]}"; do
    FLOW_ID="$(echo "$FLOW_ID" | xargs)"
    [ -z "$FLOW_ID" ] && continue

    RAW_MP4="$DEST_DIR/${FLOW_ID}.raw.mp4"
    OUT_MP4="$DEST_DIR/${FLOW_ID}.mp4"
    START_FILE="$DEST_DIR/${FLOW_ID}.start"
    END_FILE="$DEST_DIR/${FLOW_ID}.end"
    rm -f "$RAW_MP4" "$OUT_MP4" "$START_FILE" "$END_FILE"

    echo "Recording Apple Simulator video ${SHOT_VARIANT}-light/${FLOW_ID}..."
    REC_START="$(python3 -c "import time; print(f\"{time.time():.3f}\")")"
    xcrun simctl io "$SIM_ID" recordVideo --codec=h264 --force "$RAW_MP4" >/dev/null 2>&1 &
    REC_PID=$!
    sleep 1

    env TEST_RUNNER_NOTES_VIDEO_FLOW="$FLOW_ID" \
        TEST_RUNNER_NOTES_VIDEO_START_FILE="$START_FILE" \
        TEST_RUNNER_NOTES_VIDEO_END_FILE="$END_FILE" \
        TEST_RUNNER_NOTES_DEMO_SERVER_URL="http://127.0.0.1:15191" \
    xcodebuild -project Notes.xcodeproj -scheme Notes -configuration Debug \
      -destination "platform=iOS Simulator,id=$SIM_ID" \
      -derivedDataPath "$CACHE/dd-ios" \
      -clonedSourcePackagesDirPath "$CACHE/spm-cache-ios" \
      -only-testing:NotesTests/ScreenshotCaptureTests/testCaptureVideoFlows \
      CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM="" \
      test-without-building || true

    kill -INT "$REC_PID" 2>/dev/null || true
    wait "$REC_PID" 2>/dev/null || true

    if [ -s "$RAW_MP4" ]; then
      if command -v ffmpeg >/dev/null 2>&1; then
        TRIM_ARGS=()
        if [ -s "$START_FILE" ]; then
          read -r TRIM_SS TRIM_T <<< "$(python3 - "$REC_START" "$START_FILE" "$END_FILE" <<PY
import sys
from pathlib import Path
rec = float(sys.argv[1])
start = float(Path(sys.argv[2]).read_text().strip())
ss = max(0.0, start - rec - 0.35)
end_p = Path(sys.argv[3])
dur = ""
if end_p.is_file() and end_p.read_text().strip():
    end = float(end_p.read_text().strip())
    dur = f"{max(1.5, end - start + 0.7):.2f}"
print(f"{ss:.2f} {dur}")
PY
)"
          TRIM_ARGS+=(-ss "$TRIM_SS")
          if [ -n "${TRIM_T:-}" ]; then
            TRIM_ARGS+=(-t "$TRIM_T")
          fi
        fi
        ffmpeg -y -nostdin -loglevel error "${TRIM_ARGS[@]}" -i "$RAW_MP4" \
          -vf "fps=20,scale='\''min(720,iw)'\'':-2" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an "$OUT_MP4" \
          && rm -f "$RAW_MP4" \
          || mv "$RAW_MP4" "$OUT_MP4"
      else
        mv "$RAW_MP4" "$OUT_MP4"
      fi
    fi
    rm -f "$START_FILE" "$END_FILE"
  done
'
