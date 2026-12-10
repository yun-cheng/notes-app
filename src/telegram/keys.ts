/**
 * The Telegram app's keys this build was made with (its api_id and api_hash, from my.telegram.org), which every
 * Telegram app sends when it connects. They're in `.env.local` on a computer that builds the app
 * (`scripts/telegram-keys.sh` puts them there), and in Cloudflare's build settings for the live site; a build without
 * them has no Telegram live, and says so.
 */
export function telegramKeys(): { id: number; hash: string } | null {
  const id = Number(import.meta.env.VITE_TELEGRAM_API_ID);
  const hash = import.meta.env.VITE_TELEGRAM_API_HASH as string | undefined;
  return Number.isInteger(id) && id > 0 && hash && /^[0-9a-f]{32}$/i.test(hash) ? { id, hash } : null;
}
