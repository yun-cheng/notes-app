import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { effectiveExpiresAt } from '../domain/chatSettings';
import { clipLength, displayPhotoId, liveMotion, formatLocation, locationMapUrl, type FileInfo, type PhotoFacts } from '../domain/content';
import { isPureMedia, photoCaptionIn, withMediaCaption } from '../domain/mediaEntry';
import { patchMediaAttrs, type MediaPatch } from '../domain/mediaPatch';
import { exposureLine, formatTakenFields, megapixels, parseTakenFields, takenLabel } from '../domain/photoInfo';
import { peopleInPhoto } from '../domain/photoPeople';
import { pointOf } from '../domain/photoPlaces';
import { vaultAllowsPhotoOcr } from '../domain/privacyTiers';
import type { CardLocation, NoteCard, TodoCard } from '../domain/types';
import { cameraName } from '../photos/exif';
import { isAndroidBrowser } from '../photos/raw';
import { fileSize } from '../photos/service';
import { useCards, useServices } from '../state/CardsContext';
import { Icon } from './Icon';
import { useSaveOriginal } from './photoActions';
import { usePhotoPeople, useUnlockedVaultIds } from './photoPeople';
import { usePhotoPlaces } from './photoPlaces';
import { usePhotoVision } from './photoVision';
import { usePlaceName } from './placeNames';
import { PlacePicker } from './PlacePicker';
import { mapFocusPath, PHOTOS_PATH } from './paths';
import { useToast } from './Toast';
import { useUndo } from './useUndo';

/**
 * A photo's details beside it full screen, as a photo library's Info panel (since 2026-12-05): when it was taken on
 * its camera's clock, its original's name, size and pixels, the camera and how it was set, where it was taken (when
 * known, with who sees it), and Download original. Editable photos and videos let you adjust date taken (into the
 * block's `taken`) and place (into your private `photo_places` record) by hand (since 2026-12-06).
 */
export function PhotoInfo({
  id,
  facts,
  video,
  card,
  canEdit = false,
  onClose,
  onCloseViewer,
}: {
  id: string;
  facts: PhotoFacts | undefined;
  video?: FileInfo;
  card?: NoteCard | TodoCard;
  canEdit?: boolean;
  onClose: () => void;
  onCloseViewer?: () => void;
}) {
  const saveOriginal = useSaveOriginal();
  const { photos, repo } = useServices();
  const { vaults } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();
  const known = usePhotoPlaces().get(id);
  const recognized = usePhotoVision().get(id);
  const peopleData = usePhotoPeople();
  const unlockedVaults = useUnlockedVaultIds();
  const facesHere = peopleInPhoto(peopleData, id, unlockedVaults);
  const vault = card ? vaults.find((v) => v.id === card.vaultId) : undefined;
  const encryptedSpace = !!vault?.encryption;
  const allowsOcr = vaultAllowsPhotoOcr(vault);
  const isEphemeral = !!card && (!!card.viewOnce || effectiveExpiresAt(card, vault?.chat) !== null);
  const [scanning, setScanning] = useState(false);
  const { taken, camera, original } = facts ?? {};
  // Kept apart from the entry (`PhotoPlaces`): its owner's, and the others' where the space shares it.
  const place = pointOf(known?.place) ?? facts?.place;
  const who = known?.mine ? (photos.places?.sharesPlaces(known.vaultId) ? `Everyone in this space sees where it was ${video ? 'shot' : 'taken'}.` : `Only you see where it was ${video ? 'shot' : 'taken'}.`) : null;
  const when = taken ? takenLabel(taken) : null;
  const settings = camera ? exposureLine(camera) : '';
  const name = camera ? cameraName(camera) : undefined;
  const town = usePlaceName(place);

  const [editingDate, setEditingDate] = useState(false);
  const [dateVal, setDateVal] = useState('');
  const [timeVal, setTimeVal] = useState('');
  const [zoneVal, setZoneVal] = useState('');
  const [pickingPlace, setPickingPlace] = useState(false);
  const storedCaption = card ? photoCaptionIn(card, id) : '';
  const [captionVal, setCaptionVal] = useState(storedCaption);
  const captionRef = useRef<HTMLTextAreaElement>(null);
  const editableCaption = canEdit && !!card;
  const captionDirty = captionVal.trim() !== storedCaption;

  // Keep caption in sync when stepping to another photo or when Undo/sync updates the card.
  useEffect(() => {
    setCaptionVal(storedCaption);
  }, [id, storedCaption]);

  useEffect(() => {
    const el = captionRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = el.scrollHeight + 2;
    el.style.height = `${Math.min(next, 112)}px`;
    el.style.overflowY = next > 112 ? 'auto' : 'hidden';
  }, [captionVal, id]);

  // Close inline editors when stepping to another photo.
  useEffect(() => {
    setEditingDate(false);
    setPickingPlace(false);
    setScanning(false);
  }, [id]);

  // Leaving the caption by a key or a button that has already said what becomes of it: the blur doesn't save it again.
  const settled = useRef(false);
  const leaveCaption = () => {
    settled.current = true;
    captionRef.current?.blur();
    settled.current = false;
  };
  const save = (patch: MediaPatch | null, words: string) => {
    if (!card || !patch) return;
    const action = repo.action();
    void repo.update(card.id, patch);
    said(words, action);
  };
  const saveCaption = () => {
    if (!editableCaption || !card) return;
    const next = captionVal.trim();
    if (next === storedCaption) {
      setCaptionVal(storedCaption);
      return;
    }
    const words = next ? 'Caption saved' : 'Caption removed';
    if (isPureMedia(card)) {
      const content = withMediaCaption(card, next);
      save(content && { content }, words);
    } else save(patchMediaAttrs(card, id, { alt: next || null }), words);
  };

  const scanTargetId = video ? (video.poster ?? '') : displayPhotoId(id, facts);
  const canScan = canEdit && !!card && !encryptedSpace && allowsOcr && !isEphemeral && !!photos.vision && !!scanTargetId;

  const scanNow = async (force: boolean) => {
    if (!canScan || !card || !photos.vision || scanning) return;
    setScanning(true);
    try {
      const blob = await photos.blob(scanTargetId);
      if (!blob) {
        toast('Photo is not loaded on this device yet.');
        return;
      }
      const res = await photos.vision.analyze(id, card.vaultId, blob, { force });
      if (!res.ok) toast(res.message ?? 'Could not scan this photo right now.');
    } catch {
      toast('Could not scan this photo right now.');
    } finally {
      setScanning(false);
    }
  };

  const searchLabel = (label: string) => {
    onCloseViewer?.();
    void navigate(`${PHOTOS_PATH}?q=${encodeURIComponent(label)}`);
  };

  const copyOcr = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Text copied');
    } catch {
      toast("Couldn't copy text.");
    }
  };

  const editableDate = canEdit && !!card;
  // A shared space's place owned by another member stays theirs; the owner or anyone on a photo with no other member's place can edit it.
  const editablePlace = canEdit && !!card && !!photos.places && (!known || known.mine);

  const startEditDate = () => {
    const f = parseTakenFields(taken, card?.createdAt);
    setDateVal(f.date);
    setTimeVal(f.time);
    setZoneVal(f.zone);
    setEditingDate(true);
  };

  const saveDate = () => {
    if (!card) return;
    const formatted = formatTakenFields(dateVal, timeVal, zoneVal);
    if (!formatted) {
      toast('Enter a valid date and time.');
      return;
    }
    setEditingDate(false);
    save(patchMediaAttrs(card, id, { taken: formatted }), 'Date updated');
  };

  const clearDate = () => {
    if (!card) return;
    setEditingDate(false);
    save(patchMediaAttrs(card, id, { taken: null }), 'Date removed');
  };

  const savePlace = async (next: CardLocation | null) => {
    if (!card || !photos.places) return;
    try {
      if (next) {
        const prev = known?.mine ? known.place : undefined;
        await photos.places.put(id, card.vaultId, { ...(prev?.patches ? { patches: prev.patches } : {}), lat: next.lat, lng: next.lng });
      } else {
        await photos.places.remove(id);
      }
      // Clear any legacy embedded `place` attribute on older blocks so the private `photo_places` record is the sole source of truth.
      if (facts?.place) {
        const patch = patchMediaAttrs(card, id, { place: null });
        if (patch) void repo.update(card.id, patch);
      }
      toast(next ? 'Location updated' : 'Location removed');
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't save the location.");
    }
  };

  return (
    <aside className="viewer__info" aria-label="Details">
      <div className="viewer__info-head">
        <h2>Details</h2>
        <button type="button" className="viewer__info-close" aria-label="Close details" onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </div>
      {(editableCaption || storedCaption) && (
        <div className="viewer__info-caption">
          {editableCaption ? (
            <>
              <textarea
                ref={captionRef}
                className="viewer__caption-input"
                rows={1}
                maxLength={280}
                placeholder="Add a caption"
                aria-label="Caption"
                value={captionVal}
                onChange={(e) => setCaptionVal(e.target.value)}
                onBlur={() => {
                  if (captionDirty && !settled.current) saveCaption();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setCaptionVal(storedCaption);
                    leaveCaption();
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    saveCaption();
                    leaveCaption();
                  }
                }}
              />
              {captionDirty && (
                <div className="viewer__info-form-actions">
                  <button
                    type="button"
                    className="viewer__info-pill viewer__info-pill--primary"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      saveCaption();
                      leaveCaption();
                    }}
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    className="viewer__info-pill"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setCaptionVal(storedCaption);
                      leaveCaption();
                    }}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="viewer__caption-read">{storedCaption}</p>
          )}
        </div>
      )}
      {(when || editableDate) && (
        <div className="viewer__info-row">
          <Icon name="calendar" size={18} />
          <div>
            {editingDate ? (
              <form
                className="viewer__info-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  saveDate();
                }}
              >
                <div className="viewer__info-inputs">
                  <input type="date" aria-label="Date taken" value={dateVal} required onChange={(e) => setDateVal(e.target.value)} />
                  <input type="time" aria-label="Time taken" value={timeVal} onChange={(e) => setTimeVal(e.target.value)} />
                </div>
                <div className="viewer__info-form-actions">
                  <button type="submit" className="viewer__info-pill viewer__info-pill--primary">
                    Save
                  </button>
                  {taken && (
                    <button type="button" className="viewer__info-pill" onClick={clearDate}>
                      Remove
                    </button>
                  )}
                  <button type="button" className="viewer__info-pill" onClick={() => setEditingDate(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="viewer__info-line">
                  <span>{when ? when.day : 'No date taken'}</span>
                  {editableDate && (
                    <button type="button" className="viewer__info-action" onClick={startEditDate}>
                      {when ? 'Edit' : 'Add'}
                    </button>
                  )}
                </div>
                {when && <div className="viewer__info-sub">{[when.time, when.zone].filter(Boolean).join(' · ')}</div>}
              </>
            )}
          </div>
        </div>
      )}
      {video && (
        <div className="viewer__info-row">
          <Icon name="video" size={18} />
          <div>
            <div className="viewer__info-name">{video.name}</div>
            <div className="viewer__info-sub">
              {[video.duration ? clipLength(video.duration) : null, video.width && video.height ? `${video.width} × ${video.height}` : null, video.size ? fileSize(video.size) : null].filter(Boolean).join(' · ')}
            </div>
          </div>
        </div>
      )}
      {facts?.edit && (
        <div className="viewer__info-row">
          <Icon name="crop" size={18} />
          <div>
            <div className="viewer__info-line">
              <span>Edited</span>
              {canEdit && card && (
                <button
                  type="button"
                  className="viewer__info-action"
                  onClick={() => {
                    const patch = patchMediaAttrs(card, id, {
                      edit: null,
                      edited: null,
                      ...(facts.baseWidth && facts.baseHeight ? { width: facts.baseWidth, height: facts.baseHeight } : {}),
                      baseWidth: null,
                      baseHeight: null,
                    });
                    save(patch, 'Reverted to original');
                  }}
                >
                  Revert to original
                </button>
              )}
            </div>
            <div className="viewer__info-sub">Original photo is kept untouched.</div>
          </div>
        </div>
      )}
      {liveMotion(facts) && (
        <div className="viewer__info-row">
          <Icon name="live" size={18} />
          <div>
            <div>Live Photo</div>
            <div className="viewer__info-sub">
              {[liveMotion(facts)!.duration ? clipLength(liveMotion(facts)!.duration!) : null, fileSize(liveMotion(facts)!.size)].filter(Boolean).join(' · ')}
            </div>
          </div>
        </div>
      )}
      {original && (
        <div className="viewer__info-row">
          <Icon name="image" size={18} />
          <div>
            <div className="viewer__info-name">{original.name}</div>
            <div className="viewer__info-sub">
              {[original.width && original.height ? megapixels(original.width, original.height) : null, original.width && original.height ? `${original.width} × ${original.height}` : null, fileSize(original.size)].filter(Boolean).join(' · ')}
            </div>
          </div>
        </div>
      )}
      {(name || settings || camera?.lens) && (
        <div className="viewer__info-row">
          <Icon name="aperture" size={18} />
          <div>
            {name && <div>{name}</div>}
            {settings && <div className="viewer__info-sub">{settings}</div>}
            {camera?.lens && <div className="viewer__info-sub">{camera.lens}</div>}
          </div>
        </div>
      )}
      {(place || editablePlace) && (
        <div className="viewer__info-row">
          <Icon name="location" size={18} />
          <div>
            <div className="viewer__info-line">
              <span>{place ? (town ?? formatLocation(place)) : 'No location'}</span>
              {editablePlace && (
                <button type="button" className="viewer__info-action" onClick={() => setPickingPlace(true)}>
                  {place ? 'Edit' : 'Add'}
                </button>
              )}
            </div>
            {place && town && <div className="viewer__info-sub">{formatLocation(place)}</div>}
            {place && (
              <div className="viewer__info-sub">
                <button
                  type="button"
                  className="viewer__info-action"
                  onClick={() => {
                    onCloseViewer?.();
                    void navigate(mapFocusPath(place, { photoId: id, cardId: card?.id }));
                  }}
                >
                  Show on map
                </button>
                {' · '}
                <a href={locationMapUrl(place)} target="_blank" rel="noreferrer">
                  Open in Google Maps
                </a>
              </div>
            )}
            {!place && editablePlace && isAndroidBrowser() && (
              <div className="viewer__info-sub">Android removes photo locations from browser uploads. Tap Add to set it on the map.</div>
            )}
            {who && <div className="viewer__info-sub">{who}</div>}
          </div>
        </div>
      )}
      {facesHere.length > 0 && (
        <div className="viewer__info-row">
          <Icon name="smile" size={18} />
          <div className="viewer__vision">
            <div className="viewer__info-line">
              <span>People</span>
            </div>
            <div className="viewer__people-list">
              {facesHere.map(({ face, person }) => (
                <span key={face.id} className="viewer__person-chip">
                  <button
                    type="button"
                    className="viewer__person-open"
                    title={`View photos of ${person.name || 'this person'}`}
                    onClick={() => {
                      onCloseViewer?.();
                      void navigate(`${PHOTOS_PATH}?person=${encodeURIComponent(person.id)}`);
                    }}
                  >
                    <img src={face.avatar} alt="" />
                    <span>{person.name || 'Unnamed'}</span>
                  </button>
                  <button
                    type="button"
                    className="viewer__person-remove"
                    aria-label={`Remove ${person.name || 'person'} from this photo`}
                    title="Not this person"
                    onClick={() => {
                      void photos.people?.removeFace(face.id);
                      toast('Removed from this person');
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
      {(recognized || canScan || encryptedSpace || (!!vault && !allowsOcr)) && (
        <div className="viewer__info-row">
          <Icon name={encryptedSpace || !allowsOcr ? 'lock' : 'search'} size={18} />
          <div className="viewer__vision">
            <div className="viewer__info-line">
              <span>In this {video ? 'video' : 'photo'}</span>
              {canScan && (
                <button type="button" className="viewer__info-action" disabled={scanning} onClick={() => void scanNow(!!recognized)}>
                  {scanning ? 'Scanning…' : recognized ? 'Rescan' : 'Scan'}
                </button>
              )}
            </div>
            {encryptedSpace ? (
              <div className="viewer__info-sub">Encrypted spaces aren’t scanned on the server.</div>
            ) : !allowsOcr ? (
              <div className="viewer__info-sub">Photo search &amp; OCR is off for this space.</div>
            ) : recognized ? (
              <>
                {recognized.summary && <div className="viewer__info-sub viewer__vision-summary">{recognized.summary}</div>}
                {recognized.labels.length > 0 && (
                  <div className="viewer__vision-labels">
                    {recognized.labels.map((label) => (
                      <button key={label} type="button" className="viewer__vision-chip" title={`Search photos for "${label}"`} onClick={() => searchLabel(label)}>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="viewer__info-sub">Not scanned for search yet.</div>
            )}
          </div>
        </div>
      )}
      {recognized?.ocr && (
        <div className="viewer__info-row">
          <Icon name="transcript" size={18} />
          <div className="viewer__vision">
            <div className="viewer__info-line">
              <span>Text in {video ? 'video' : 'photo'}</span>
              <button type="button" className="viewer__info-action" onClick={() => void copyOcr(recognized.ocr)}>
                Copy
              </button>
            </div>
            <pre className="viewer__vision-ocr">{recognized.ocr}</pre>
          </div>
        </div>
      )}
      {!when && !original && !name && !place && !editableDate && !editablePlace && !recognized && !canScan && (
        <p className="viewer__info-sub">
          {video ? 'This video says nothing more of itself: it was added before videos kept their details, or its file had none.' : 'This photo says nothing more of itself: it was added before photos kept their details, or its file had none.'}
        </p>
      )}
      {original && (
        <button type="button" className="btn viewer__info-download" onClick={() => void saveOriginal(original)}>
          <Icon name="download" size={16} />
          Download original
        </button>
      )}
      {pickingPlace && (
        <PlacePicker
          prompt={video ? 'Press the map where it was shot, or find a town.' : 'Press the map where it was taken, or find a town.'}
          initial={place}
          onSave={(loc) => void savePlace(loc)}
          onClose={() => setPickingPlace(false)}
        />
      )}
    </aside>
  );
}
