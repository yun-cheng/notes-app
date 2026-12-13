#!/usr/bin/env bash
# Captures Android Emulator screenshots (and optional flow videos) against the seeded local demo server,
# pulls them off the emulator, and compresses any recorded MP4s for the gallery.
#
# Usage (from android/ working directory):
#   bash ../scripts/screenshots/capture-android-emu.sh <variant-prefix> <output-dir>
set -euo pipefail

VARIANT="${1:?variant prefix required}"
OUT_DIR="${2:?output dir required}"

adb reverse tcp:5191 tcp:5191

EXTRA_ARGS=()
if [ -n "${CAPTURE_SCREENS:-}" ]; then
  EXTRA_ARGS+=("-Pandroid.testInstrumentationRunnerArguments.captureScreens=$CAPTURE_SCREENS")
fi
if [ -n "${CAPTURE_VIDEOS:-}" ]; then
  EXTRA_ARGS+=("-Pandroid.testInstrumentationRunnerArguments.captureVideos=$CAPTURE_VIDEOS")
fi

bash ../scripts/screenshots/with-demo-server.sh \
  ./gradlew :app:connectedDebugAndroidTest \
    -Pandroid.testInstrumentationRunnerArguments.class=dev.notesapp.app.EmulatorScreenshotTest \
    -Pandroid.testInstrumentationRunnerArguments.captureScreenshots=true \
    -Pandroid.testInstrumentationRunnerArguments.variantPrefix="$VARIANT" \
    -Pandroid.testInstrumentationRunnerArguments.demoServerUrl=http://127.0.0.1:5191 \
    "${EXTRA_ARGS[@]}" || {
  adb logcat -d -s EmuShots | tail -n 50 || true
  adb logcat -d -b crash | tail -n 80 || true
  cat app/build/outputs/androidTest-results/connected/debug/*.xml 2>/dev/null || true
  exit 1
}

rm -rf "$OUT_DIR"
adb pull /data/local/tmp/notes-screenshots "$OUT_DIR"

if command -v ffmpeg >/dev/null 2>&1; then
  # Stitch any fallback frame sequences (`<flow>_frames/f_%04d.png`) into compact H.264 MP4s.
  for fdir in "$OUT_DIR"/*/*_frames; do
    [ -d "$fdir" ] || continue
    mp4="${fdir%_frames}.mp4"
    ffmpeg -y -framerate 6 -i "$fdir/f_%04d.png" -vf "scale='min(720,iw)':-2" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an "$mp4" >/dev/null 2>&1 || rm -f "$mp4"
    rm -rf "$fdir"
  done
  for mp4 in "$OUT_DIR"/*/*.mp4; do
    [ -f "$mp4" ] || continue
    ffmpeg -y -i "$mp4" -vf "fps=20,scale='min(720,iw)':-2" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an "${mp4}.tmp.mp4" >/dev/null 2>&1 \
      && mv "${mp4}.tmp.mp4" "$mp4" \
      || rm -f "${mp4}.tmp.mp4"
  done
fi

find "$OUT_DIR" -maxdepth 3 -type f | sort
