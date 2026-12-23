import { useId, useMemo } from 'react';
import { displayPhotoId, mediaItems } from '../domain/content';
import { onEveryPage } from '../domain/library';
import type { RailSpacingChoice } from '../domain/rail';
import { useCards, useServices } from '../state/CardsContext';
import { useFeature } from '../state/features';
import { Section } from './components';
import {
  LINK_STYLES,
  LOCK_AFTERS,
  MAP_STYLES,
  PHOTO_STYLES,
  RAIL_SPACINGS,
  setDisplayPrefs,
  TEXT_SIZES,
  THEMES,
  useDisplayPrefs,
  WEEK_STARTS,
  type LinkStyle,
  type LockAfter,
  type MapStylePref,
  type PhotoStyle,
  type TextSize,
  type Theme,
  type WeekStart,
} from './displayPrefs';
import { usePhotoPeople, usePhotoPeopleProgress } from './photoPeople';
import { eligibleVisionPhotos, usePhotoVision, usePhotoVisionProgress } from './photoVision';
import { setViewOnly, useViewOnly } from './viewOnly';

/** Settings, Appearance: theme, text size, view-only mode, journal previews and rail, photo stacks, map style, and calendar weeks. */
export function LookSection() {
  const prefs = useDisplayPrefs();
  const viewOnly = useViewOnly();
  const photoAiOn = useFeature('photo_ai');
  return (
    <>
      <Section title="Look">
        <p className="prose-note">On this device.</p>
        <Choice label="Theme" options={THEMES} value={prefs.theme} onPick={(theme: Theme) => setDisplayPrefs({ theme })} />
        <Choice label="Text size" options={TEXT_SIZES} value={prefs.textSize} onPick={(textSize: TextSize) => setDisplayPrefs({ textSize })} />
        <p className="prose-note">The size of entries' text, in the journal and an open entry.</p>
        <div className="setting-toggles vault-gap">
          <SettingToggle
            label="View only"
            note="Prevents accidental edits while reading; tap the eye in the header to turn it off."
            checked={viewOnly}
            onChange={setViewOnly}
          />
        </div>
      </Section>
      <DisplaySection />
      <Section title="Photos">
        <div className="setting-toggles">
          <SettingToggle
            label="Stack similar photos"
            note="Automatically group similar shots taken close together into a single tile on the Photos page, showing the top pick first."
            checked={prefs.photoStacks === 'on'}
            onChange={(on) => setDisplayPrefs({ photoStacks: on ? 'on' : 'off' })}
          />
          {photoAiOn && (
            <SettingToggle
              label="Search inside photos"
              note="Off by default. Sends new photos to server AI so search can match objects, scenes, and text (never for encrypted spaces, or spaces with Photo search & OCR turned off)."
              checked={prefs.photoSearch === 'on'}
              onChange={(on) => setDisplayPrefs({ photoSearch: on ? 'on' : 'off' })}
            />
          )}
        </div>
        {photoAiOn && <PhotoSearchStatus enabled={prefs.photoSearch === 'on'} />}
        <PeopleScanStatus />
      </Section>
      <Section title="Map">
        <div className="field-row">
          <label className="field-row__label" htmlFor="pref-map-style">
            Map style
          </label>
          <select id="pref-map-style" value={prefs.mapStyle} onChange={(e) => setDisplayPrefs({ mapStyle: e.target.value as MapStylePref })}>
            {(Object.keys(MAP_STYLES) as MapStylePref[]).map((key) => (
              <option key={key} value={key}>
                {MAP_STYLES[key]}
              </option>
            ))}
          </select>
        </div>
        <p className="prose-note">
          Auto uses Bright while the app is light and Night blue while it’s dark. You can also change it on the Map. Places are named on this device, from{' '}
          <a href="https://www.geonames.org/" target="_blank" rel="noreferrer">
            GeoNames
          </a>
          .
        </p>
      </Section>
      <Section title="Calendar">
        <Choice label="Weeks start on" options={WEEK_STARTS} value={prefs.weekStart} onPick={(weekStart: WeekStart) => setDisplayPrefs({ weekStart })} />
      </Section>
    </>
  );
}

/** Settings → Appearance → Photos: live photo vision index count and manual backfill trigger for older photos. */
function PhotoSearchStatus({ enabled }: { enabled: boolean }) {
  const { index, vaults, locked } = useCards();
  const { photos } = useServices();
  const vision = usePhotoVision();
  const progress = usePhotoVisionProgress();

  const eligible = useMemo(() => eligibleVisionPhotos(index.live, vaults, locked), [index.live, vaults, locked]);

  if (!eligible.length) return null;
  const indexed = eligible.filter((item) => vision.has(item.id)).length;
  const missing = eligible.length - indexed;

  return (
    <div className="vision-scan-row">
      <span className="prose-note">
        {progress.running
          ? `Scanning ${progress.done} of ${progress.total} photos…`
          : `${indexed.toLocaleString()} of ${eligible.length.toLocaleString()} photos indexed`}
      </span>
      {progress.running ? (
        <button type="button" className="btn" onClick={() => photos.vision?.stopScan()}>
          Stop
        </button>
      ) : (
        enabled &&
        missing > 0 && (
          <button
            type="button"
            className="btn"
            onClick={() => void photos.vision?.scanMissing(eligible, (displayId) => photos.blob(displayId))}
          >
            Scan older photos ({missing.toLocaleString()})
          </button>
        )
      )}
      {progress.limited && <p className="prose-note">Daily scan limit reached — more will resume tomorrow.</p>}
      {progress.unavailable && <p className="prose-note">Photo search indexing isn’t set up on this server yet.</p>}
    </div>
  );
}

/** Settings → Appearance → Photos: on-device People face scanning (works offline and in encrypted spaces). */
function PeopleScanStatus() {
  const { index, vaults, locked } = useCards();
  const { photos } = useServices();
  const people = usePhotoPeople();
  const progress = usePhotoPeopleProgress();

  const scannable = useMemo(() => {
    const unlocked = new Set(vaults.filter((v) => !locked.has(v.id)).map((v) => v.id));
    const seen = new Set<string>();
    const out: { id: string; displayId: string; vaultId: string }[] = [];
    for (const card of index.live) {
      if (card.type === 'tag' || !unlocked.has(card.vaultId)) continue;
      for (const m of onEveryPage(card, mediaItems)) {
        if (m.video || seen.has(m.id)) continue;
        seen.add(m.id);
        out.push({ id: m.id, displayId: displayPhotoId(m.id, m.facts), vaultId: card.vaultId });
      }
    }
    return out;
  }, [index, vaults, locked]);

  if (!scannable.length) return null;
  const scannedSet = new Set(people.scanned);
  const scannedCount = scannable.filter((p) => scannedSet.has(p.id)).length;
  const remaining = scannable.length - scannedCount;

  return (
    <div className="vision-people-block">
      <div className="field-row">
        <span className="field-row__label">People (on-device)</span>
      </div>
      <p className="prose-note">
        Group matching faces across photos on this device so you can name and filter by people. Runs 100% locally in your browser and works in encrypted spaces too.
      </p>
      <div className="vision-scan-row">
        <span className="prose-note">
          {progress.running
            ? progress.loadingModel
              ? 'Loading face model (~12 MB)…'
              : `Scanning ${progress.done} of ${progress.total} photos…`
            : `${scannedCount.toLocaleString()} of ${scannable.length.toLocaleString()} photos scanned · ${people.people.length} ${people.people.length === 1 ? 'person' : 'people'}`}
        </span>
        {progress.running ? (
          <button type="button" className="btn" onClick={() => photos.people?.stopScan()}>
            Stop
          </button>
        ) : (
          <>
            {remaining > 0 && (
              <button
                type="button"
                className="btn"
                onClick={() => void photos.people?.scanPhotos(scannable, (displayId) => photos.blob(displayId))}
              >
                Scan photos for people ({remaining.toLocaleString()})
              </button>
            )}
            {(people.people.length > 0 || people.scanned.length > 0) && (
              <button type="button" className="btn" onClick={() => void photos.people?.clearAll()}>
                Reset people
              </button>
            )}
          </>
        )}
        {progress.error && <p className="prose-note">{progress.error}</p>}
      </div>
    </div>
  );
}

/** Settings, Privacy and security: how long Screen-Locked spaces stay open on this device. */
export function PrivacyDeviceSection() {
  const prefs = useDisplayPrefs();
  return (
    <Section title="Screen-Locked spaces">
      <div className="field-row">
        <label className="field-row__label" htmlFor="lock-after-select">
          Lock after
        </label>
        <select
          id="lock-after-select"
          aria-label="Lock after"
          value={prefs.lockAfter}
          onChange={(e) => setDisplayPrefs({ lockAfter: e.target.value as LockAfter })}
        >
          {(Object.keys(LOCK_AFTERS) as LockAfter[]).map((key) => (
            <option key={key} value={key}>
              {LOCK_AFTERS[key]}
            </option>
          ))}
        </select>
      </div>
      <p className="prose-note">
        How long a Screen-Locked space stays open while idle on this device. “Leaving the space” locks immediately when you switch away; all Screen-Locked spaces lock on reload or background.
      </p>
    </Section>
  );
}

/** How link and photo previews look under journal entries, and how the rail spaces its years, on this device. */
export function DisplaySection() {
  const prefs = useDisplayPrefs();
  return (
    <Section title="Journal display">
      <p className="prose-note">How web links and photos show under entries on this device. Links in the text can always be clicked.</p>
      <Choice label="Link previews" options={LINK_STYLES} value={prefs.links} onPick={(links: LinkStyle) => setDisplayPrefs({ links })} />
      <Choice label="Photos" options={PHOTO_STYLES} value={prefs.photos} onPick={(photos: PhotoStyle) => setDisplayPrefs({ photos })} />
      <Choice label="Rail years" options={RAIL_SPACINGS} value={prefs.rail} onPick={(rail: RailSpacingChoice) => setDisplayPrefs({ rail })} />
      <p className="prose-note">
        Controls how the date rail spaces years on long pages: proportional by count, or larger near the year you’re reading.
      </p>
    </Section>
  );
}

export function Choice<T extends string>({ label, options, value, onPick }: { label: string; options: Record<T, string>; value: T; onPick: (value: T) => void }) {
  return (
    <div className="field-row">
      <span className="field-row__label">{label}</span>
      <div className="segmented" role="group" aria-label={label}>
        {(Object.keys(options) as T[]).map((key) => (
          <button key={key} type="button" aria-pressed={value === key} onClick={() => onPick(key)}>
            {options[key]}
          </button>
        ))}
      </div>
    </div>
  );
}

export function SettingToggle({
  label,
  note,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  note?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <label className="setting-toggle">
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-labelledby={`${id}-label`}
        aria-describedby={note ? `${id}-note` : undefined}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        <strong id={`${id}-label`}>{label}</strong>
        {note && (
          <span id={`${id}-note`} className="prose-note">
            {note}
          </span>
        )}
      </span>
    </label>
  );
}
