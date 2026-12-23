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

API_PORT="${NOTES_API_PORT:-18788}"
WEB_PORT="${NOTES_WEB_PORT:-15191}"

# Start the local demo server once for the entire flow batch instead of restarting Wrangler per flow.
if [ -z "${NOTES_VIDEOS_IN_DEMO_SERVER:-}" ]; then
  export NOTES_VIDEOS_IN_DEMO_SERVER=1
  exec env NOTES_API_PORT="$API_PORT" NOTES_WEB_PORT="$WEB_PORT" \
    bash ../scripts/screenshots/with-demo-server.sh bash "$0" ${1+"$@"}
fi

DEST_DIR="$SHOT_OUT/${SHOT_VARIANT}-light"
mkdir -p "$DEST_DIR"

transcode() {
  local raw_mp4="$1"
  local out_mp4="$2"
  local trim_ss="${3:-}"
  local trim_t="${4:-}"
  local in_args=()
  local out_args=()
  [ -n "$trim_ss" ] && in_args+=(-ss "$trim_ss")
  [ -n "$trim_t" ] && out_args+=(-t "$trim_t")
  # Pass -ss before -i (fast seek) and -t after -i (reliable output duration on VFR simctl MP4s).
  # ffmpeg with `-ss` near/past EOF can exit 0 while producing a ~260B header-only MP4, so require >= 1 KB.
  ffmpeg -y -nostdin -loglevel error ${in_args[@]+"${in_args[@]}"} -i "$raw_mp4" ${out_args[@]+"${out_args[@]}"} \
    -vf "fps=20,scale='min(720,iw)':-2" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an "$out_mp4" \
    && [ -s "$out_mp4" ] && [ "$(wc -c < "$out_mp4")" -ge 1024 ]
}

# Prints "<seek-seconds> <duration-seconds|empty>" for trimming a raw recording to the flow's start/end stamps.
# Args: raw_duration rec_end_epoch start_stamp_file end_stamp_file
compute_trim() {
  python3 - "$@" <<'PY'
import sys
from pathlib import Path

MIN_RAW_TRIM_SEC = 2.0
MIN_CLIP_SEC = 1.5
LEAD_PAD_SEC = 0.25
# Zero trail pad because each flow already pumps 500-800ms before END_FILE; extra pad captures SpringBoard on exit.
TRAIL_PAD_SEC = 0.0

try:
    raw_dur = float(sys.argv[1])
except ValueError:
    raw_dur = 0.0
rec_end = float(sys.argv[2])
start = float(Path(sys.argv[3]).read_text().strip())
end_p = Path(sys.argv[4])
# Anchor from REC_END because simctl recordVideo starts its timeline on the first framebuffer draw.
ss = max(0.0, min(raw_dur - MIN_CLIP_SEC, raw_dur - (rec_end - start) - LEAD_PAD_SEC)) if raw_dur > MIN_RAW_TRIM_SEC else 0.0
dur = ""
if end_p.is_file() and end_p.read_text().strip():
    end = float(end_p.read_text().strip())
    dur = f"{max(MIN_CLIP_SEC, end - start + TRAIL_PAD_SEC):.2f}"
print(f"{ss:.2f} {dur}")
PY
}

IFS=',' read -ra FLOWS <<< "$CAPTURE_VIDEOS"
for FLOW_ID in "${FLOWS[@]}"; do
  FLOW_ID="$(echo "$FLOW_ID" | xargs)"
  [ -z "$FLOW_ID" ] && continue

  RAW_MP4="$DEST_DIR/${FLOW_ID}.raw.mp4"
  OUT_MP4="$DEST_DIR/${FLOW_ID}.mp4"
  START_FILE="$DEST_DIR/${FLOW_ID}.start"
  END_FILE="$DEST_DIR/${FLOW_ID}.end"
  rm -f "$RAW_MP4" "$OUT_MP4" "$START_FILE" "$END_FILE"

  echo "Recording Apple Simulator video ${SHOT_VARIANT}-light/${FLOW_ID}..."
  xcrun simctl io "$SIM_ID" recordVideo --codec=h264 --force "$RAW_MP4" >/dev/null 2>&1 &
  REC_PID=$!
  sleep 1

  env TEST_RUNNER_NOTES_VIDEO_FLOW="$FLOW_ID" \
      TEST_RUNNER_NOTES_VIDEO_START_FILE="$START_FILE" \
      TEST_RUNNER_NOTES_VIDEO_END_FILE="$END_FILE" \
      TEST_RUNNER_NOTES_DEMO_SERVER_URL="http://127.0.0.1:${WEB_PORT}" \
  xcodebuild -project Notes.xcodeproj -scheme Notes -configuration Debug \
    -destination "platform=iOS Simulator,id=$SIM_ID" \
    -derivedDataPath "$CACHE/dd-ios" \
    -clonedSourcePackagesDirPath "$CACHE/spm-cache-ios" \
    -only-testing:NotesTests/ScreenshotCaptureTests/testCaptureVideoFlows \
    CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM="" \
    test-without-building || true

  kill -INT "$REC_PID" 2>/dev/null || true
  wait "$REC_PID" 2>/dev/null || true
  REC_END="$(python3 -c 'import time; print(f"{time.time():.3f}")')"

  if [ -s "$RAW_MP4" ]; then
    if command -v ffmpeg >/dev/null 2>&1; then
      TRIM_SS=""
      TRIM_T=""
      if [ -s "$START_FILE" ] && command -v ffprobe >/dev/null 2>&1; then
        RAW_DUR="$(ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "$RAW_MP4" 2>/dev/null || echo 0)"
        if TRIM_OUT="$(compute_trim "$RAW_DUR" "$REC_END" "$START_FILE" "$END_FILE" 2>/dev/null)"; then
          read -r TRIM_SS TRIM_T <<< "$TRIM_OUT"
        fi
      fi
      if transcode "$RAW_MP4" "$OUT_MP4" "$TRIM_SS" "$TRIM_T"; then
        rm -f "$RAW_MP4"
      elif { [ -n "$TRIM_SS" ] || [ -n "$TRIM_T" ]; } && transcode "$RAW_MP4" "$OUT_MP4"; then
        rm -f "$RAW_MP4"
      else
        mv "$RAW_MP4" "$OUT_MP4"
      fi
    else
      mv "$RAW_MP4" "$OUT_MP4"
    fi
  fi
  rm -f "$START_FILE" "$END_FILE"
done
