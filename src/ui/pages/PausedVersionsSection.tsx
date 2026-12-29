import { useEffect, useState } from 'react';
import { PAUSE_PLATFORMS, type PausedVersions, type PausePlatform } from '../../domain/appVersions';
import { fetchPausedVersions, pauseVersions, unpauseVersions } from '../../sync/http';
import { Section } from '../components';

const NAMES: Record<PausePlatform, string> = {
  web: 'Web',
  android: 'Android',
  mac: 'Mac',
  ios: 'iPhone and iPad',
  older: 'Apps from before 2026-12-30',
};
/** Only whole apps can be paused here: their versions aren't known (`pauseProblem`). */
const WHOLE: PausePlatform[] = ['ios', 'older'];

const range = (p: PausedVersions) => (!p.through ? 'every version' : p.from ? `${p.from} to ${p.through}` : `${p.through} and older`);

/** Stops a bad version of an app from changing anything until it's updated (`server/pausedVersions.ts`). */
export function PausedVersionsSection() {
  const [paused, setPaused] = useState<PausedVersions[] | null>(null);
  const [platform, setPlatform] = useState<PausePlatform>('android');
  const [from, setFrom] = useState('');
  const [through, setThrough] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const run = async (change: () => Promise<{ paused: PausedVersions[] }>) => {
    setBusy(true);
    setProblem(null);
    try {
      setPaused((await change()).paused);
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'That didn’t go through. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void run(fetchPausedVersions);
  }, []);

  const whole = WHOLE.includes(platform);
  const pause = async () => {
    const all = whole || !through.trim();
    if (all && !confirm(`Pause every version of ${NAMES[platform]}? Nothing anyone changes there syncs until you let it go again.`)) return;
    const done = await run(() => pauseVersions(platform, whole ? { from: '', through: '', message } : { from, through, message }));
    if (!done) return;
    setFrom('');
    setThrough('');
    setMessage('');
  };

  return (
    <Section title="Paused app versions">
      <p className="muted admin-note" style={{ marginBottom: 12 }}>
        For a release that does harm. A paused version changes nothing on the server, writes nothing to Telegram, and asks the person to update. What
        they write stays on their device and syncs once they have. It takes effect within a minute.
      </p>
      {paused?.length ? (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>App</th>
                <th>Paused</th>
                <th>What people are told</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {paused.map((p) => (
                <tr key={p.platform}>
                  <td>
                    <strong>{NAMES[p.platform]}</strong>
                  </td>
                  <td className="admin-num--alert">{range(p)}</td>
                  <td>{p.message || <span className="muted">Only that there’s a problem</span>}</td>
                  <td>
                    <button type="button" className="btn" disabled={busy} aria-label={`Let ${NAMES[p.platform]} go again`} onClick={() => void run(() => unpauseVersions(p.platform))}>
                      Let go
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        paused && <p className="admin-ok">No version is paused.</p>
      )}
      <form
        className="admin-pause"
        onSubmit={(e) => {
          e.preventDefault();
          void pause();
        }}
      >
        <label>
          <span className="muted">App</span>
          <select value={platform} onChange={(e) => setPlatform(e.target.value as PausePlatform)}>
            {PAUSE_PLATFORMS.map((p) => (
              <option key={p} value={p}>
                {NAMES[p]}
              </option>
            ))}
          </select>
        </label>
        {!whole && (
          <>
            <label>
              <span className="muted">First bad version</span>
              <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="Any before it too" />
            </label>
            <label>
              <span className="muted">Last bad version</span>
              <input value={through} onChange={(e) => setThrough(e.target.value)} placeholder="Every version" />
            </label>
          </>
        )}
        <label className="admin-pause__why">
          <span className="muted">What was wrong, for the people using it</span>
          <input value={message} maxLength={200} onChange={(e) => setMessage(e.target.value)} placeholder="It sent old photos again." />
        </label>
        <button type="submit" className="btn" disabled={busy || !paused}>
          Pause
        </button>
      </form>
      {problem && (
        <p className="admin-num--alert" role="alert">
          {problem}
        </p>
      )}
    </Section>
  );
}
