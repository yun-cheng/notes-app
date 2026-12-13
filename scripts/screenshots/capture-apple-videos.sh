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
mkdir -p "$DEST_DIR"

IFS=',' read -ra FLOWS <<< "$CAPTURE_VIDEOS"
for FLOW_ID in "${FLOWS[@]}"; do
  FLOW_ID="$(echo "$FLOW_ID" | xargs)"
  [ -z "$FLOW_ID" ] && continue

  RAW_MP4="$DEST_DIR/${FLOW_ID}.raw.mp4"
  OUT_MP4="$DEST_DIR/${FLOW_ID}.mp4"
  rm -f "$RAW_MP4" "$OUT_MP4"

  echo "Recording Apple Simulator video ${SHOT_VARIANT}-light/${FLOW_ID}..."
  xcrun simctl io "$SIM_ID" recordVideo --codec=h264 --force "$RAW_MP4" >/dev/null 2>&1 &
  REC_PID=$!
  sleep 1

  NOTES_API_PORT=18788 NOTES_WEB_PORT=15191 bash ../scripts/screenshots/with-demo-server.sh \
    env TEST_RUNNER_NOTES_VIDEO_FLOW="$FLOW_ID" \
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
      ffmpeg -y -i "$RAW_MP4" -vf "fps=20,scale='min(720,iw)':-2" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an "$OUT_MP4" >/dev/null 2>&1 \
        && rm -f "$RAW_MP4" \
        || mv "$RAW_MP4" "$OUT_MP4"
    else
      mv "$RAW_MP4" "$OUT_MP4"
    fi
  fi
done
