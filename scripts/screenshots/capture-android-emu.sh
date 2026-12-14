#!/usr/bin/env bash
# Captures Android Emulator screenshots (and optional flow videos) against the seeded local demo server,
# pulls them off the emulator, and encodes any recorded MP4s / frame sequences for the gallery.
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
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} || {
  adb logcat -d -s EmuShots | tail -n 50 || true
  adb logcat -d -b crash | tail -n 80 || true
  cat app/build/outputs/androidTest-results/connected/debug/*.xml 2>/dev/null || true
  exit 1
}

rm -rf "$OUT_DIR"
adb pull /data/local/tmp/notes-screenshots "$OUT_DIR"

if command -v ffmpeg >/dev/null 2>&1; then
  FFMPEG_H264_OPTS=(-nostdin -loglevel error -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -movflags +faststart -an)

  # First compress native `screenrecord` MP4s before stitching frame-sequence fallbacks so fallback
  # videos are never double-encoded. Remove corrupt/unreadable MP4s instead of publishing broken clips.
  for mp4 in "$OUT_DIR"/*/*.mp4; do
    [ -f "$mp4" ] || continue
    if ffmpeg -y -i "$mp4" -vf "fps=20,scale='min(720,iw)':-2" "${FFMPEG_H264_OPTS[@]}" "${mp4}.tmp.mp4"; then
      mv "${mp4}.tmp.mp4" "$mp4"
    else
      echo "Warning: removing corrupt or unreadable emulator video $mp4" >&2
      rm -f "${mp4}.tmp.mp4" "$mp4"
    fi
  done

  # Stitch software-emulator JPEG frame fallbacks (`<flow>_frames/f_%04d.jpg`) at 6 fps
  # (matching the 160 ms capture cadence in `EmulatorScreenshotTest.kt`).
  for fdir in "$OUT_DIR"/*/*_frames; do
    [ -d "$fdir" ] || continue
    mp4="${fdir%_frames}.mp4"
    if ! ffmpeg -y -framerate 6 -i "$fdir/f_%04d.jpg" -vf "scale='min(720,iw)':-2" "${FFMPEG_H264_OPTS[@]}" "$mp4"; then
      rm -f "$mp4"
      echo "Failed to stitch fallback video frames in $fdir" >&2
      exit 1
    fi
    rm -rf "$fdir"
  done
else
  for fdir in "$OUT_DIR"/*/*_frames; do
    if [ -d "$fdir" ]; then
      echo "ffmpeg is required to stitch fallback video frames in $fdir" >&2
      exit 1
    fi
  done
fi

find "$OUT_DIR" -maxdepth 3 -type f | sort
