import { useEffect, useRef, useState } from 'react';
import { isDark } from '../ui/displayPrefs';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { fetchConfig } from '../sync/http';
import type { Account } from '../sync/protocol';
import { Avatar } from '../ui/Avatar';
import { Icon } from '../ui/Icon';

interface GoogleIdentityServices {
  accounts: {
    id: {
      initialize(options: { client_id: string; callback: (response: { credential: string }) => void }): void;
      renderButton(parent: HTMLElement, options: Record<string, unknown>): void;
    };
  };
}

declare global {
  interface Window {
    google?: GoogleIdentityServices;
  }
}

const GIS_SRC = 'https://accounts.google.com/gsi/client';

function loadGoogleScript(): Promise<GoogleIdentityServices> {
  return new Promise((resolve, reject) => {
    if (window.google) return resolve(window.google);
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.onload = () => (window.google ? resolve(window.google) : reject(new Error('Google sign-in did not load')));
    script.onerror = () => reject(new SyncOffline('Google sign-in could not be reached'));
    document.head.appendChild(script);
  });
}

type Phase = 'loading' | 'ready' | 'unconfigured' | 'offline' | 'busy';

interface SignInProps {
  onCredential: (credential: string) => Promise<void>;
  /** Accounts still signed in on this browser, opened with one press. */
  accounts?: Account[];
  onPick?: (account: Account) => void;
  /** Given while adding another account, to go back to the open one. */
  onCancel?: () => void;
}

export function SignInScreen({ onCredential, accounts = [], onPick, onCancel }: SignInProps) {
  const button = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<string | null>(null);
  const handler = useRef(onCredential);
  handler.current = onCredential;

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { googleClientId } = await fetchConfig();
        if (!active) return;
        if (!googleClientId) return setPhase('unconfigured');
        const google = await loadGoogleScript();
        if (!active || !button.current) return;
        google.accounts.id.initialize({
          client_id: googleClientId,
          callback: ({ credential }) => {
            setPhase('busy');
            setError(null);
            handler.current(credential).catch((err: unknown) => {
              console.error(err);
              setPhase('ready');
              setError(
                err instanceof SyncOffline
                  ? "You're offline. Connect and try again."
                  : err instanceof SyncAuthExpired
                    ? 'Google could not confirm that account. Try again.'
                    : 'Sign-in failed. Try again.',
              );
            });
          },
        });
        const dark = isDark();
        google.accounts.id.renderButton(button.current, { theme: dark ? 'filled_black' : 'outline', size: 'large', shape: 'pill', text: 'signin_with', width: 260 });
        setPhase('ready');
      } catch (err) {
        if (!active) return;
        console.error(err);
        setPhase(err instanceof SyncOffline ? 'offline' : 'unconfigured');
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="signin">
      <div className="signin__card">
        <div className="signin__mark" aria-hidden="true">
          <Icon name="notes" size={28} />
        </div>
        <h1>{onCancel ? 'Add an account' : 'Notes'}</h1>
        <p className="signin__lede">
          {onCancel ? 'Sign in with another Google account. You stay signed in to this one, and can switch back any time.' : 'Your notes, todos and diary, on every device.'}
        </p>
        {accounts.length > 0 && onPick && (
          <div className="signin__accounts">
            {accounts.map((a) => (
              <button key={a.id} type="button" className="signin__account" onClick={() => onPick(a)}>
                <Avatar account={a} size={36} />
                <span className="account-menu__who">
                  <strong>Continue as {a.name}</strong>
                  <span>{a.email}</span>
                </span>
              </button>
            ))}
            <p className="signin__note">Or use another Google account:</p>
          </div>
        )}
        <div className="signin__button" ref={button} hidden={phase !== 'ready'} />
        {phase === 'loading' && <p className="signin__note">Getting sign-in ready…</p>}
        {phase === 'busy' && <p className="signin__note">Signing you in…</p>}
        {phase === 'offline' && <p className="signin__note">Connect to the internet to sign in.</p>}
        {phase === 'unconfigured' && <p className="signin__note">Sign-in isn't available yet.</p>}
        {error && (
          <p className="signin__error" role="alert">
            {error}
          </p>
        )}
        {onCancel && (
          <button type="button" className="btn btn--quiet signin__cancel" onClick={onCancel}>
            Cancel
          </button>
        )}
        <p className="signin__foot">
          <a href="/privacy.html">Privacy</a>
        </p>
      </div>
    </main>
  );
}
