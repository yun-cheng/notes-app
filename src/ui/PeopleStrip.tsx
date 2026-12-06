import { useEffect, useState } from 'react';
import type { PersonSummary } from '../domain/photoPeople';
import { count as plural } from '../domain/plural';
import { useServices } from '../state/CardsContext';
import { Icon } from './Icon';
import { usePhotoPeopleProgress } from './photoPeople';
import { useToast } from './Toast';

/**
 * Horizontal People strip at the top of Photos (like Google Photos / Apple Photos) with circular face avatars, plus an
 * active Person banner for renaming, merging duplicate clusters, hiding, or clearing back to all photos.
 */
export function PeopleStrip({
  people,
  selectedId,
  onSelect,
  onScan,
  unscannedCount,
}: {
  people: readonly PersonSummary[];
  selectedId: string | undefined;
  onSelect: (personId: string | null) => void;
  onScan: () => void;
  unscannedCount: number;
}) {
  const { photos } = useServices();
  const progress = usePhotoPeopleProgress();
  const toast = useToast();
  const selected = selectedId ? people.find((p) => p.id === selectedId) : undefined;
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [merging, setMerging] = useState(false);

  useEffect(() => {
    setRenaming(false);
    setMerging(false);
  }, [selectedId]);

  // Active Person header when filtered to a single person.
  if (selected) {
    const others = people.filter((p) => p.id !== selected.id);
    const saveName = async () => {
      await photos.people?.rename(selected.id, draftName);
      setRenaming(false);
      toast(draftName.trim() ? `Named ${draftName.trim()}` : 'Name cleared');
    };
    const mergeInto = async (target: PersonSummary) => {
      await photos.people?.merge(selected.id, target.id);
      setMerging(false);
      onSelect(target.id);
      toast(`Merged into ${target.name || 'person'}`);
    };
    return (
      <section className="person-header" aria-label={selected.name || 'Person'}>
        <img className="person-header__avatar" src={selected.avatar} alt="" />
        <div className="person-header__body">
          {renaming ? (
            <form
              className="person-header__rename"
              onSubmit={(e) => {
                e.preventDefault();
                void saveName();
              }}
            >
              <input
                type="text"
                autoFocus
                maxLength={60}
                placeholder="Add a name…"
                aria-label="Person name"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
              />
              <button type="submit" className="btn btn--primary">
                Save
              </button>
              <button type="button" className="btn" onClick={() => setRenaming(false)}>
                Cancel
              </button>
            </form>
          ) : (
            <div className="person-header__title-row">
              <h2 className="person-header__name">{selected.name || 'Unnamed person'}</h2>
              <span className="person-header__count">{plural(selected.photoIds.length, 'photo')}</span>
            </div>
          )}
          <div className="person-header__actions">
            {!renaming && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDraftName(selected.name);
                  setRenaming(true);
                }}
              >
                <Icon name="edit" size={14} />
                {selected.name ? 'Rename' : 'Add name'}
              </button>
            )}
            {others.length > 0 && (
              <button type="button" className="btn" aria-expanded={merging} onClick={() => setMerging((v) => !v)}>
                Merge with…
              </button>
            )}
            <button
              type="button"
              className="btn"
              onClick={() => {
                void photos.people?.toggleHide(selected.id);
                if (!selected.hidden) {
                  onSelect(null);
                  toast('Hidden from People strip');
                }
              }}
            >
              <Icon name={selected.hidden ? 'eye' : 'hide'} size={14} />
              {selected.hidden ? 'Unhide' : 'Hide'}
            </button>
            <button type="button" className="btn" onClick={() => onSelect(null)}>
              All photos
            </button>
          </div>
          {merging && others.length > 0 && (
            <div className="person-header__merge" role="region" aria-label="Merge with another person">
              <span className="prose-note">Combine with:</span>
              <div className="person-header__merge-list">
                {others.map((other) => (
                  <button key={other.id} type="button" className="person-header__merge-chip" onClick={() => void mergeInto(other)}>
                    <img src={other.avatar} alt="" />
                    <span>{other.name || 'Unnamed'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (!people.length && !progress.running) return null;

  return (
    <section className="people-strip" aria-label="People">
      <div className="people-strip__head">
        <span className="people-strip__title">People</span>
        {progress.running ? (
          <span className="people-strip__status">
            {progress.loadingModel ? 'Loading face model…' : `Scanning ${progress.done} of ${progress.total}…`}
            <button type="button" className="link-btn" onClick={() => photos.people?.stopScan()}>
              Stop
            </button>
          </span>
        ) : (
          unscannedCount > 0 && (
            <button type="button" className="link-btn people-strip__scan" onClick={onScan}>
              Scan {unscannedCount > 1 ? `(${unscannedCount.toLocaleString()})` : ''}
            </button>
          )
        )}
      </div>
      <div className="people-strip__row">
        {people.map((person) => (
          <button
            key={person.id}
            type="button"
            className="person-pill"
            title={person.name ? `${person.name} (${plural(person.photoIds.length, 'photo')})` : `Unnamed person (${plural(person.photoIds.length, 'photo')})`}
            onClick={() => onSelect(person.id)}
          >
            <span className="person-pill__avatar-wrap">
              <img className="person-pill__avatar" src={person.avatar} alt="" />
              <span className="person-pill__count">{person.photoIds.length}</span>
            </span>
            <span className={`person-pill__name${person.name ? '' : ' is-unnamed'}`}>{person.name || 'Add name'}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
