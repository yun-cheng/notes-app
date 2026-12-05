import { clipLength, formatLocation, locationMapUrl, type FileInfo, type PhotoFacts } from '../domain/content';
import { exposureLine, megapixels, takenLabel } from '../domain/photoInfo';
import { fileSize } from '../photos/service';
import { cameraName } from '../photos/exif';
import { useSaveOriginal } from './photoActions';
import { Icon } from './Icon';
import { usePlaceName } from './placeNames';
import { usePhotoPlaces } from './photoPlaces';
import { useServices } from '../state/CardsContext';
import { pointOf } from '../domain/photoPlaces';

/**
 * A photo's details beside it full screen, as a photo library's Info panel (since 2026-12-05): when it was taken on
 * its camera's clock, its original's name, size and pixels, the camera and how it was set, where it was taken (when
 * known, with who sees it), and Download original. A photo added before photos kept their details says so.
 */
export function PhotoInfo({ id, facts, video, onClose }: { id: string; facts: PhotoFacts | undefined; video?: FileInfo; onClose: () => void }) {
  const saveOriginal = useSaveOriginal();
  const { photos } = useServices();
  const known = usePhotoPlaces().get(id);
  const { taken, camera, original } = facts ?? {};
  // Kept apart from the entry (`PhotoPlaces`): its owner's, and the others' where the space shares it.
  const place = pointOf(known?.place) ?? facts?.place;
  const who = known?.mine ? (photos.places?.sharesPlaces(known.vaultId) ? `Everyone in this space sees where it was ${video ? 'shot' : 'taken'}.` : `Only you see where it was ${video ? 'shot' : 'taken'}.`) : null;
  const when = taken ? takenLabel(taken) : null;
  const settings = camera ? exposureLine(camera) : '';
  const name = camera ? cameraName(camera) : undefined;
  const town = usePlaceName(place);
  return (
    <aside className="viewer__info" aria-label="Details">
      <div className="viewer__info-head">
        <h2>Details</h2>
        <button type="button" className="viewer__info-close" aria-label="Close details" onClick={onClose}>
          <Icon name="close" size={18} />
        </button>
      </div>
      {when && (
        <div className="viewer__info-row">
          <Icon name="calendar" size={18} />
          <div>
            <div>{when.day}</div>
            <div className="viewer__info-sub">{[when.time, when.zone].filter(Boolean).join(' · ')}</div>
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
      {place && (
        <div className="viewer__info-row">
          <Icon name="location" size={18} />
          <div>
            <div>{town ?? formatLocation(place)}</div>
            <div className="viewer__info-sub">
              {town && `${formatLocation(place)} · `}
              <a href={locationMapUrl(place)} target="_blank" rel="noreferrer">
                Open in Maps
              </a>
            </div>
            {who && <div className="viewer__info-sub">{who}</div>}
          </div>
        </div>
      )}
      {!when && !original && !name && !place && <p className="viewer__info-sub">{video ? 'This video says nothing more of itself: it was added before videos kept their details, or its file had none.' : 'This photo says nothing more of itself: it was added before photos kept their details, or its file had none.'}</p>}
      {original && (
        <button type="button" className="btn viewer__info-download" onClick={() => void saveOriginal(original)}>
          <Icon name="download" size={16} />
          Download original
        </button>
      )}
    </aside>
  );
}
