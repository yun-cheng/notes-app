import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { quickNotesVault } from '../domain/access';
import {
  FAVORITE_STICKERS_KEY,
  isDriveBackedSticker,
  readFavoriteStickers,
  readStickerLabels,
  readTelegramStickersEverywhere,
  STICKER_LABELS_KEY,
  TELEGRAM_STICKERS_EVERYWHERE_KEY,
  toggleFavoriteSticker,
  withStickerLabel,
  type FavoriteSticker,
} from '../domain/stickers';
import { useCards } from '../state/CardsContext';
import { saveStickerFavorites, saveStickerLabels, saveTelegramStickersEverywhere } from '../state/stickerSync';
import { useTelegramStatus } from '../telegram/status';
import { Choice } from './DisplaySection';
import { Icon } from './Icon';
import { StickerMaker, type MadeSticker } from './StickerMaker';
import { useToast } from './Toast';
import { Section } from './components';
import { usePhotoUrl } from './editor/photo';

const TG_STICKER_SCOPE: Record<'off' | 'on', string> = {
  off: 'Linked chats only',
  on: 'All spaces',
};

function SavedStickerThumb({
  sticker,
  label,
  onRemove,
}: {
  sticker: FavoriteSticker;
  label?: string;
  onRemove: () => void;
}) {
  const thumbId = sticker.isVideo && sticker.poster ? sticker.poster : sticker.id;
  const { url } = usePhotoUrl(thumbId, 160);
  return (
    <div className="stickers-settings__tile">
      {url ? (
        <img src={url} alt={label || sticker.emoji || 'Sticker'} className="stickers-settings__img" loading="lazy" />
      ) : (
        <span className="sticker-tile__placeholder">{sticker.emoji || '…'}</span>
      )}
      {label && <span className="sticker-tile__label">{label}</span>}
      <button
        type="button"
        className="stickers-settings__remove"
        aria-label={`Remove ${label || sticker.emoji || 'sticker'} from favorites`}
        title="Remove from favorites"
        onClick={onRemove}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}

/**
 * Settings -> Stickers: create custom transparent stickers from any photo on-device and manage saved favorite stickers.
 */
export function StickersSettingsSection() {
  const { vaults, accountId, locked, photos, repo, drafts } = useCards();
  const toast = useToast();
  const tgStatus = useTelegramStatus(accountId);
  const [making, setMaking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [favorites, setFavorites] = useState<FavoriteSticker[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [tgEverywhere, setTgEverywhere] = useState(() =>
    readTelegramStickersEverywhere(drafts.get('stickers', 'tgEverywhere')),
  );

  useEffect(() => {
    let alive = true;
    const load = () =>
      void Promise.all([
        repo.getMeta(FAVORITE_STICKERS_KEY),
        repo.getMeta(STICKER_LABELS_KEY),
        repo.getMeta(TELEGRAM_STICKERS_EVERYWHERE_KEY),
      ]).then(([rawFavs, rawLabels, rawTgEverywhere]) => {
        if (!alive) return;
        setFavorites(readFavoriteStickers(rawFavs));
        setLabels(readStickerLabels(rawLabels));
        const draftTg = drafts.get('stickers', 'tgEverywhere');
        setTgEverywhere(readTelegramStickersEverywhere(draftTg !== undefined ? draftTg : rawTgEverywhere));
      });
    load();
    const unsubMeta = repo.subscribeMeta(load);
    const unsubDrafts = drafts.subscribe((kind) => {
      if (kind === 'stickers') load();
    });
    return () => {
      alive = false;
      unsubMeta();
      unsubDrafts();
    };
  }, [repo, drafts]);

  const setTgScope = async (value: 'off' | 'on') => {
    const enabled = value === 'on';
    setTgEverywhere(enabled);
    await saveTelegramStickersEverywhere(repo, drafts, enabled);
  };

  const localFavorites = favorites.filter((s) => isDriveBackedSticker(s));

  const handleCreate = async (made: MadeSticker) => {
    if (saving) return;
    const targetVault = quickNotesVault(vaults, accountId) ?? vaults.find((v) => !locked.has(v.id));
    if (!targetVault) {
      toast('Unlock a space before saving a sticker.');
      return;
    }
    setSaving(true);
    try {
      const file = new File([made.blob], 'Sticker.webp', { type: made.blob.type || 'image/webp' });
      const id = await photos.add(file, targetVault.id);
      const prev = readFavoriteStickers(await repo.getMeta(FAVORITE_STICKERS_KEY));
      const { list } = toggleFavoriteSticker(prev, { id, ...(made.emoji ? { emoji: made.emoji } : {}) });
      setFavorites(list);
      await saveStickerFavorites(repo, drafts, list);
      if (made.label) {
        const prevLabels = readStickerLabels(await repo.getMeta(STICKER_LABELS_KEY));
        const nextLabels = withStickerLabel(prevLabels, id, made.label);
        setLabels(nextLabels);
        await saveStickerLabels(repo, drafts, nextLabels);
      }
      setMaking(false);
      toast('Saved sticker to Favorites');
    } catch (err) {
      console.warn('Save sticker:', err);
      toast('Couldn’t save that sticker.');
    } finally {
      setSaving(false);
    }
  };

  const removeFavorite = async (sticker: FavoriteSticker) => {
    const { list } = toggleFavoriteSticker(favorites, sticker);
    setFavorites(list);
    await saveStickerFavorites(repo, drafts, list);
  };

  const tgConnected = tgStatus.kind === 'on' || tgStatus.kind === 'starting';

  return (
    <>
      <Section title="Telegram stickers">
        <Choice
          label="Use Telegram stickers in all spaces"
          options={TG_STICKER_SCOPE}
          value={tgEverywhere ? 'on' : 'off'}
          onPick={(v) => void setTgScope(v)}
        />
        <p className="prose-note">
          {!tgEverywhere ? (
            'Your Telegram sticker packs appear only in linked Telegram chats. Turn on All spaces to also send them from your connected Telegram account in your own notes and shared spaces.'
          ) : tgConnected ? (
            'Your installed Telegram sticker packs and saved Telegram stickers are available in every space on this device. Others see sent stickers normally without needing Telegram.'
          ) : tgStatus.kind === 'problem' ? (
            <>
              Enabled — {tgStatus.message} Check <Link to="/settings/data">Your data</Link> if it keeps failing.
            </>
          ) : (
            <>
              Enabled — connect your Telegram account in <Link to="/settings/data">Your data</Link> to load your sticker packs on this device.
            </>
          )}
        </p>
      </Section>

      <Section title="Make a sticker">
        <p className="prose-note">
          Turn any photo into a transparent sticker on this device — with edge cutout, die-cut outline, caption text, and a search label. New stickers save straight to your Favorites so you can send them in any space.
        </p>
        <div className="stickers-settings__actions">
          <button type="button" className="btn btn--primary" onClick={() => setMaking(true)}>
            <Icon name="plus" size={16} />
            <span>Make a sticker</span>
          </button>
        </div>
      </Section>

      <Section title="Favorite stickers">
        {localFavorites.length > 0 ? (
          <div className="stickers-settings__grid">
            {localFavorites.map((s) => (
              <SavedStickerThumb key={s.id} sticker={s} label={labels[s.id]} onRemove={() => void removeFavorite(s)} />
            ))}
          </div>
        ) : (
          <p className="prose-note">No saved stickers yet. Make one from a photo above, or star any sticker from the composer picker.</p>
        )}
      </Section>

      {making && (
        <StickerMaker
          busy={saving}
          submitLabel="Save sticker"
          busyLabel="Saving…"
          onCreate={handleCreate}
          onClose={() => setMaking(false)}
        />
      )}
    </>
  );
}
