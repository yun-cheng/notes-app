import { Component, useState, type ReactNode } from 'react';
import { REPORT_WORDS } from '../domain/reports';
import { note, plainError, plainPage } from '../state/trail';
import { reportClientError } from '../state/telemetry';
import { sendReport } from '../sync/http';
import { APP_VERSION, appPlatform, reportDetails } from './reportDetails';

/** A page that can't be drawn says so, with a way on and a way to report it, where it used to leave an empty window. */
export class CrashScreen extends Component<{ children: ReactNode }, { crashed: boolean }> {
  state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  componentDidCatch(error: unknown) {
    note('error', `The page crashed at ${plainPage(location.pathname, location.search)}: ${plainError(error)}`);
    reportClientError(error, location.pathname);
  }
  render() {
    return this.state.crashed ? <Crashed /> : this.props.children;
  }
}

function Crashed() {
  const [words, setWords] = useState('');
  const [state, setState] = useState<'ready' | 'sending' | 'sent' | 'failed'>('ready');
  const [clientId] = useState(() => crypto.randomUUID());
  const send = async () => {
    setState('sending');
    try {
      await sendReport({ client_id: clientId, kind: 'bug', body: words.trim() || 'The page crashed.', details: await reportDetails(), platform: appPlatform(), version: APP_VERSION, shots: [] });
      setState('sent');
    } catch {
      setState('failed');
    }
  };
  return (
    <main className="connect report">
      <div className="connect__card">
        <h1>Something went wrong</h1>
        <p className="prose-note">This page couldn't be shown. Your notes are safe on this device and in your account.</p>
        <div className="button-row">
          <button type="button" className="btn btn--primary" onClick={() => location.reload()}>
            Reload
          </button>
          <a className="btn" href="/journal">
            Go to the journal
          </a>
        </div>
        {/* A public link may be read without an account, which a report needs. */}
        {location.pathname.startsWith('/s/') ? null : state === 'sent' ? (
          <p>Sent. Thank you!</p>
        ) : (
          <>
            <h2>Tell us about it</h2>
            <textarea className="text-input report__words" rows={3} maxLength={REPORT_WORDS} value={words} placeholder="What were you doing? (optional)" aria-label="What were you doing?" onChange={(e) => setWords(e.target.value)} />
            <p className="prose-note">Sent with the error, your device and settings, and the pages and buttons used just before. Not what's in your notes.</p>
            {state === 'failed' && <p className="lock-panel__error">That didn't go through. Check your connection and try again.</p>}
            <div className="button-row">
              <button type="button" className="btn" disabled={state === 'sending'} onClick={() => void send()}>
                {state === 'sending' ? 'Sending…' : 'Send report'}
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
