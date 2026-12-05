import { ADD_PLACES, setDisplayPrefs, useDisplayPrefs, type AddPlace } from './displayPrefs';
import { Section } from './components';
import { Choice } from './DisplaySection';
import { askForPlace } from './location';
import { useToast } from './Toast';

/**
 * Whether entries written on this device get where it is, as the + menu's Current location gives one entry: every
 * entry, written in the box, in a calendar's or board's box, or as a New note. Off unless turned on; turning it on
 * asks the browser for leave there and then, and stays off if it's refused. Pasted and imported entries keep none.
 */
export function LocationSection() {
  const prefs = useDisplayPrefs();
  const toast = useToast();
  const pick = async (addPlace: AddPlace) => {
    if (addPlace === 'on' && !(await askForPlace())) return toast('Location access was refused. Allow it for this site in the browser, then turn this on again.');
    setDisplayPrefs({ addPlace });
  };
  return (
    <Section title="Location">
      <Choice label="Add location to new entries" options={ADD_PLACES} value={prefs.addPlace} onPick={(addPlace: AddPlace) => void pick(addPlace)} />
      <p className="prose-note">
        {prefs.addPlace === 'on'
          ? 'Each entry written on this device gets where it was written, shown under it and in the open entry, where it can be taken off. Everyone in a shared space sees it; an encrypted space keeps it encrypted.'
          : 'Entries get a place only when you add one from + in the writing box. On, each entry written on this device gets where it was written.'}
      </p>
    </Section>
  );
}
