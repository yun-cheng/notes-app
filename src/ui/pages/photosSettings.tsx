import { useCallback, useEffect, useState } from 'react';
import { count } from '../../domain/plural';
import { Link, useLocation, useNavigate } from 'react-router';
import { useCards, usePhotoState } from '../../state/CardsContext';
import { fileSize, type PhotoProblem } from '../../photos/service';
import { disconnectDrive, fetchDriveStorage, startDriveConnect, type DriveStorage, type DriveStorageStatus } from '../../sync/http';
import { Section } from '../components';
import { useToast } from '../Toast';

const RESULT: Record<string, string> = {
  connected: 'Google Drive is connected. Waiting photos and files will upload now.',
  denied: 'Google Drive was not connected.',
  expired: 'That took too long. Try connecting Google Drive again.',
  failed: "Google Drive couldn't be connected. Try again.",
};

/** How the sentence about waiting photos and files ends, for each reason they wait. */
const WHY: Record<NonNullable<PhotoProblem>, string> = {
  needs_drive: ' until Google Drive is connected.',
  not_configured: ' until storage is set up on the server.',
  offline: ' until you are back online.',
  expired: ' until you sign in again.',
  error: '. Some uploads failed and will be retried.',
};

/** A Google Drive storage bar: "4.2 GB of 15 GB used" (or just "X used" for an unlimited Workspace account). */
function DriveStorageMeter({ storage, appBytes }: { storage: DriveStorage; appBytes: number }) {
  const pct = storage.limit ? Math.min(1, storage.used / storage.limit) : null;
  const tone = pct !== null && pct >= 0.95 ? ' is-full' : pct !== null && pct >= 0.85 ? ' is-warn' : '';
  return (
    <div className="storage-meter">
      <div className="storage-meter__head">
        <span className="storage-meter__used">
          {storage.limit ? `${fileSize(storage.used)} of ${fileSize(storage.limit)} used` : `${fileSize(storage.used)} used`}
        </span>
        {pct !== null && <span className={`storage-meter__pct${tone}`}>{Math.round(pct * 100)}%</span>}
      </div>
      {storage.limit !== null && (
        <progress className={`storage-meter__bar${tone}`} value={Math.min(storage.used, storage.limit)} max={storage.limit} aria-label="Google Drive storage" />
      )}
      {appBytes > 0 && <p className="prose-note">About {fileSize(appBytes)} is from photos, videos and files in this app.</p>}
    </div>
  );
}

/** Settings, Account and sync: how full the connected Google Drive is, since originals fill it much faster. */
export function DriveStorageSection() {
  const [drive, setDrive] = useState<DriveStorageStatus | null>(null);
  const [offline, setOffline] = useState(false);

  const load = useCallback(() => {
    setOffline(false);
    fetchDriveStorage().then(setDrive, () => setOffline(true));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const pct = drive?.storage?.limit ? drive.storage.used / drive.storage.limit : 0;

  return (
    <Section title="Google Drive storage">
      {offline ? (
        <p className="prose-note">Connect to the internet to check Google Drive storage.</p>
      ) : !drive ? (
        <p className="prose-note">Checking Google Drive storage…</p>
      ) : !drive.configured ? (
        <p className="prose-note">Photo and file storage isn’t set up on this server yet.</p>
      ) : !drive.connected ? (
        <p className="prose-note">
          Google Drive isn’t connected yet. Connect it in <Link to="/settings/data">Your data</Link> to sync photos, originals and files.
        </p>
      ) : drive.storage ? (
        <>
          <DriveStorageMeter storage={drive.storage} appBytes={drive.appBytes} />
          <p className="prose-note vault-gap">
            Connected{drive.email ? ` to ${drive.email}` : ''}. Originals and videos count toward your Google storage.{' '}
            <Link to="/settings/data">Manage Drive</Link>
            {pct >= 0.85 && (
              <>
                {' · '}
                <a href="https://one.google.com/storage" target="_blank" rel="noopener noreferrer">
                  Manage Google storage
                </a>
              </>
            )}
          </p>
        </>
      ) : (
        <>
          <p className="prose-note">
            Connected{drive.email ? ` to ${drive.email}` : ''}. Couldn’t check Google Drive storage right now.
          </p>
          <div className="button-row">
            <button type="button" className="btn" onClick={load}>
              Try again
            </button>
          </div>
        </>
      )}
    </Section>
  );
}

/** Settings: where photos are stored, and any waiting to upload. */
export function PhotosSection() {
  const toast = useToast();
  const navigate = useNavigate();
  const { search, pathname } = useLocation();
  const { pending, problem, noDrive } = usePhotoState();
  const { vaults } = useCards();
  const [drive, setDrive] = useState<DriveStorageStatus | null>(null);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    fetchDriveStorage().then(setDrive, () => setOffline(true));
  }, []);

  // Google sends the browser back here with the result of connecting.
  useEffect(() => {
    const result = new URLSearchParams(search).get('drive');
    if (!result) return;
    toast(RESULT[result] ?? RESULT.failed);
    void navigate(pathname, { replace: true });
  }, [search, pathname, navigate, toast]);

  const connect = async () => {
    try {
      location.href = await startDriveConnect();
    } catch {
      toast("Couldn't start connecting. Check your connection and try again.");
    }
  };

  const disconnect = async () => {
    try {
      await disconnectDrive();
      setDrive((d) => d && { ...d, connected: false, email: null, storage: null });
      toast('Google Drive disconnected. Photos already there stay in your Drive.');
    } catch {
      toast("Couldn't disconnect. Check your connection and try again.");
    }
  };

  const waiting = pending ? `${count(pending, 'photo or file is', 'photos and files are')} waiting to upload` : '';
  // Waiting only in spaces others own, whose Google Drive isn't this account's to connect.
  const othersDrive = problem === 'needs_drive' && !noDrive.some((id) => (vaults.find((v) => v.id === id)?.role ?? 'owner') === 'owner');
  const why = othersDrive ? " until the space's owner connects Google Drive." : problem ? WHY[problem] : '.';

  return (
    <Section title="Photos and files">
      <p className="prose-note">
        Photos and attached files (up to 25 MB each) are saved on this device first, then uploaded to a folder called “Notes app photos” in the Google Drive of the space's owner. The app can
        only see files it created there.
      </p>
      {offline && <p className="prose-note vault-gap">Connect to the internet to see whether Google Drive is connected.</p>}
      {drive && !drive.configured && <p className="prose-note vault-gap">Photo and file storage isn't set up on the server yet, so they stay on the device that added them for now.</p>}
      {drive?.configured && (
        <>
          {drive.connected && drive.storage && (
            <div className="vault-gap">
              <DriveStorageMeter storage={drive.storage} appBytes={drive.appBytes} />
            </div>
          )}
          <div className="button-row vault-gap">
            {drive.connected ? (
              <>
                <span className="prose-note">Connected{drive.email ? ` to ${drive.email}` : ''}.</span>
                <button type="button" className="btn" onClick={() => void disconnect()}>
                  Disconnect Google Drive
                </button>
              </>
            ) : (
              <button type="button" className="btn btn--primary" onClick={() => void connect()}>
                Connect Google Drive
              </button>
            )}
          </div>
        </>
      )}
      {waiting && <p className="prose-note vault-gap">{waiting + why}</p>}
    </Section>
  );
}
