#!/bin/sh
# Asks for the Telegram app's api_id and api_hash (from https://my.telegram.org/apps, App configuration) and writes
# them to .env.local, which git ignores, for the live Telegram connection. Neither is shown as it's typed or printed
# after, so they stay off the screen and out of any terminal log. Run it from anywhere: sh scripts/telegram-keys.sh
set -eu
cd "$(dirname "$0")/.."

restore() { stty echo 2>/dev/null || true; }
trap 'restore; printf "\nStopped; nothing was saved.\n"; exit 1' INT TERM

ask() {
  stty -echo
  printf '%s' "$1"
  read -r answer
  restore
  printf '\n'
}

ask 'App api_id (a number), then Return: '
id=$answer
case "$id" in
  '' | *[!0-9]*) echo "That isn't a number. Nothing was saved; run it again." >&2; exit 1 ;;
esac

ask 'App api_hash (32 letters and numbers), then Return: '
hash=$answer
if ! printf '%s' "$hash" | grep -Eq '^[0-9a-fA-F]{32}$'; then
  echo "That isn't 32 letters and numbers. Nothing was saved; run it again." >&2
  exit 1
fi

# Everything else already in .env.local stays; only these two lines are replaced.
umask 077
kept=$(mktemp)
if [ -f .env.local ]; then grep -Ev '^VITE_TELEGRAM_API_(ID|HASH)=' .env.local > "$kept" || true; fi
{
  cat "$kept"
  printf 'VITE_TELEGRAM_API_ID=%s\n' "$id"
  printf 'VITE_TELEGRAM_API_HASH=%s\n' "$hash"
} > .env.local
rm -f "$kept"
chmod 600 .env.local
echo "Saved to .env.local (only you can read it, and git ignores it). Restart npm run dev to use them."
