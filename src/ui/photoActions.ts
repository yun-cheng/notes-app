import { displayTitle, photoOf, type PhotoOriginal } from '../domain/content';
import { count as plural } from '../domain/plural';
import { photoFileNames, type PhotoItem } from '../domain/photos';
import { zip } from '../domain/zip';
import { useCards, useToday } from '../state/CardsContext';
import { useToast } from './Toast';

const count = (n: number) => plural(n, 'photo');

/** Whether this browser can hand photos to another app, as a phone's share sheet does. */
export const canSharePhotos = () => typeof navigator.canShare === 'function' && typeof navigator.share === 'function';

/** Saves a file this page made, under `name`. */
export function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
}

/**
 * What can be done with photos picked on the Photos page, all at once: download them (one as itself, more in a zip),
 * or share them. A photo not on this device and not yet
 * uploaded from the one it was added on is left out, and the toast says so.
 */
export function usePhotoActions() {
  const { photos } = useCards();
  const today = useToday();
  const toast = useToast();

  /**
   * The photos' files, named by day and entry, and how many weren't here: each one's original, as it came from the
   * camera, when it has one (since 2026-12-05), else the copy shown.
   */
  const gather = async (items: readonly PhotoItem[]) => {
    const original = (i: PhotoItem) => (i.facts?.edited ? undefined : i.facts?.original);
    const blobs = await Promise.all(
      items.map(async (i) => {
        if (i.facts?.edited) return (await photos.blob(i.facts.edited).catch(() => null)) ?? photos.blob(i.id).catch(() => null);
        return (original(i) && (await photos.blob(original(i)!.id).catch(() => null))) || photos.blob(i.id).catch(() => null);
      }),
    );
    const here = items.flatMap((item, k) => (blobs[k] ? [{ item, blob: blobs[k] }] : []));
    const names = photoFileNames(
      here.map(({ item, blob }) => {
        const o = original(item);
        const whole = o && blob.size === o.size;
        return { day: item.day, title: displayTitle(item.card), mime: whole ? o.mime : blob.type, ...(whole ? { ext: /\.(\w{2,5})$/.exec(o.name)?.[1] } : {}) };
      }),
    );
    return { files: here.map(({ item, blob }, k) => ({ name: names[k], blob, date: new Date(item.card.createdAt) })), missing: items.length - here.length };
  };
  const notHere = (n: number, of: number) =>
    n === of ? (n === 1 ? "This photo hasn't been uploaded from its device yet." : "These photos haven't been uploaded from their devices yet.") : `${count(n)} left out: not uploaded from ${n === 1 ? 'its device' : 'their devices'} yet`;

  const download = async (items: readonly PhotoItem[]) => {
    const { files, missing } = await gather(items);
    if (!files.length) return toast(notHere(missing, items.length));
    if (files.length === 1) save(files[0].blob, files[0].name);
    else {
      const stored = await Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.blob.arrayBuffer()), date: f.date })));
      save(new Blob(zip(stored) as BlobPart[], { type: 'application/zip' }), `Photos ${today}.zip`);
    }
    if (missing) toast(notHere(missing, items.length));
  };

  const share = async (items: readonly PhotoItem[]) => {
    const { files, missing } = await gather(items);
    if (!files.length) return toast(notHere(missing, items.length));
    const shared = files.map((f) => new File([f.blob], f.name, { type: f.blob.type }));
    if (!navigator.canShare({ files: shared })) return toast("This browser can't share these photos.");
    try {
      await navigator.share({ files: shared });
      if (missing) toast(notHere(missing, items.length));
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return;
      // Getting the photos took long enough for the browser to stop taking it as the press; they're quicker now.
      toast(e instanceof Error && e.name === 'NotAllowedError' ? 'Press Share again to share them.' : "Couldn't share the photos.");
    }
  };

  return { download, share };
}

/**
 * Download original: the photo's original as it came, or, when it can't be had (offline, or one the server couldn't
 * take where it was taken out of in time for someone it isn't theirs to see), the photo as shown, saying so.
 */
export function useSaveOriginal() {
  const { photos } = useCards();
  const toast = useToast();
  return async (original: PhotoOriginal) => {
    const whole = await photos.blob(original.id).catch(() => null);
    if (whole) return save(whole, original.name);
    const shown = await photos.blob(photoOf(original.id)).catch(() => null);
    if (!shown) return toast('This photo isn’t available offline.');
    save(shown, `${original.name.replace(/\.[^.]+$/, '')}.${shown.type === 'image/png' ? 'png' : shown.type === 'image/webp' ? 'webp' : 'jpg'}`);
    toast('Saved the photo as shown: its original couldn’t be sent here.');
  };
}
