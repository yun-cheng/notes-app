import { Section } from './components';
import type { RailSpacingChoice } from '../domain/rail';
import {
  LINK_STYLES,
  LOCK_AFTERS,
  MAP_STYLES,
  PHOTO_STACKS,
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
  type PhotoStacksPref,
  type PhotoStyle,
  type TextSize,
  type Theme,
  type WeekStart,
} from './displayPrefs';

/** Settings, Appearance: the theme and text size, the journal's previews and rail, photo stacks, map style and the calendar's weeks. */
export function LookSection() {
  const prefs = useDisplayPrefs();
  return (
    <>
      <Section title="Look">
        <p className="prose-note">On this device.</p>
        <Choice label="Theme" options={THEMES} value={prefs.theme} onPick={(theme: Theme) => setDisplayPrefs({ theme })} />
        <Choice label="Text size" options={TEXT_SIZES} value={prefs.textSize} onPick={(textSize: TextSize) => setDisplayPrefs({ textSize })} />
        <p className="prose-note">The size of entries' text, in the journal and an open entry.</p>
      </Section>
      <DisplaySection />
      <Section title="Photos">
        <Choice label="Stack similar photos" options={PHOTO_STACKS} value={prefs.photoStacks} onPick={(photoStacks: PhotoStacksPref) => setDisplayPrefs({ photoStacks })} />
        <p className="prose-note">
          Automatically group similar shots taken close together into a single tile on the Photos page, showing the top pick first.
        </p>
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
          Match app uses Bright in light mode and high-contrast Night blue in dark mode. You can also switch map themes directly on the Map.
        </p>
      </Section>
      <Section title="Calendar">
        <Choice label="Weeks start on" options={WEEK_STARTS} value={prefs.weekStart} onPick={(weekStart: WeekStart) => setDisplayPrefs({ weekStart })} />
      </Section>
    </>
  );
}

/** Settings, Privacy and security: how long private spaces stay open on this device. */
export function PrivacyDeviceSection() {
  const prefs = useDisplayPrefs();
  return (
    <Section title="Private spaces">
      <Choice label="Lock after" options={LOCK_AFTERS} value={prefs.lockAfter} onPick={(lockAfter: LockAfter) => setDisplayPrefs({ lockAfter })} />
      <p className="prose-note">
        How long a private space stays open on this device with nothing done. It always locks when the app goes to the background or the
        page is reloaded.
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
        The rail beside a long page gives each year room for its entries, or, nearer years larger, more room to the years nearest the one you're
        reading, less the further off. It changes once the pointer leaves the rail.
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
