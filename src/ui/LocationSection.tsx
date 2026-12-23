import { ADD_PLACES, setDisplayPrefs, useDisplayPrefs, type AddPlace } from './displayPrefs';
import { Section } from './components';
import { Choice } from './DisplaySection';
import { Link } from 'react-router';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { useCards } from '../state/CardsContext';
import { askForPlace, usePlaceChoices } from './location';
import { useToast } from './Toast';

/**
 * Whether entries written on this device get where it is, as the + menu's Current location gives one entry: every
 * entry, written in the box, in a calendar's or board's box, or as a New note. Off unless turned on; turning it on
 * asks the browser for leave there and then, and stays off if it's refused. Pasted and imported entries keep none.
 * It's the default: a space can have its own, from its settings (Just for you), listed here with a way to each.
 */
export function LocationSection() {
  const prefs = useDisplayPrefs();
  const toast = useToast();
  const { vaults, locked } = useCards();
  const choices = usePlaceChoices();
  // The spaces with their own choice on this device, hiding locked hidden spaces and respecting disguised names.
  const own = vaults.filter((v) => choices[v.id] && !(v.hidden && locked.has(v.id)));
  const pick = async (addPlace: AddPlace) => {
    if (addPlace === 'on' && !(await askForPlace())) return toast('Location access was refused. Allow it for this site in the browser, then turn this on again.');
    setDisplayPrefs({ addPlace });
  };
  return (
    <Section title="Location">
      <Choice label="Add location to new entries" options={ADD_PLACES} value={prefs.addPlace} onPick={(addPlace: AddPlace) => void pick(addPlace)} />
      <p className="prose-note">
        {prefs.addPlace === 'on'
          ? 'Tags new entries on this device with your current place (visible to shared-space members; encrypted in encrypted spaces).'
          : 'Off by default. You can still attach a place to any entry from + in the writing box.'}
      </p>
      {own.length > 0 && (
        <p className="prose-note">
          {own.length === 1 ? 'One space has its own: ' : `${own.length} spaces have their own: `}
          {own.map((v, i) => (
            <span key={v.id}>
              {i > 0 && ', '}
              <Link to={`/vault/${encodeURIComponent(v.id)}/preferences`}>{resolveLockedDisplay(v, locked.has(v.id)).name}</Link> ({choices[v.id] === 'on' ? 'On' : 'Off'})
            </span>
          ))}
          .
        </p>
      )}
    </Section>
  );
}
