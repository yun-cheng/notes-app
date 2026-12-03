import { useEffect, useRef, useState, type FormEvent } from 'react';
import { biometricKey, verifyBiometric } from '../auth/biometric';
import { isMemberCopy } from '../crypto/vaultKeys';
import { MIN_PIN_LENGTH, pinFoundWithin } from '../domain/pin';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { Icon } from './Icon';
import { PinInput } from './PinInput';
import { usePopover } from './usePopover';
import { useVaultEncryption } from './useVaultEncryption';

/**
 * What the box is asking for: the PIN; or, having forgotten it, the recovery key (an owner of an encrypted vault) and
 * then a new PIN (an owner, or a member asking its owner for the key again).
 */
type Step = 'pin' | 'key' | 'newPin';

/**
 * A vault locked by a PIN, as its journal shows it: like any vault, so a locked one doesn't stand out. Everything is
 * said in entries, and everything asked for is typed in the usual writing box, whose + is a lock (Use fingerprint and
 * Forgot PIN? where they apply, or Use my PIN while recovering) and which has no mic: the PIN, and after Forgot PIN?
 * the recovery key and a new PIN, each asked for by an entry, as a chat would. PINs show as dots (`PinInput`, never a
 * password box). A hidden vault's name is never shown.
 */
export function LockedVault({ vault }: { vault: Vault }) {
  const { locks, repo } = useCards();
  const crypt = useVaultEncryption();
  const [step, setStep] = useState<Step>('pin');
  const [value, setValue] = useState('');
  // The recovery key typed, kept until a new PIN goes with it.
  const [recoveryKey, setRecoveryKey] = useState('');
  const [busy, setBusy] = useState(false);
  // What the vault has said since it showed, oldest first: each an entry under the first.
  const [said, setSaid] = useState<{ id: number; text: string }[]>([]);
  const [credential, setCredential] = useState<string | null>(null);
  const menu = usePopover<HTMLDivElement>();
  const box = useRef<HTMLInputElement>(null);
  const next = useRef(0);
  // A member's copy of an encrypted vault's key has no recovery key: they ask its owner for it again.
  const member = !!vault.encryption && isMemberCopy(vault.encryption);

  useEffect(() => {
    void repo.getMeta(biometricKey(vault.id)).then((v) => setCredential(typeof v === 'string' ? v : null));
  }, [repo, vault.id]);

  const say = (...texts: string[]) => setSaid((s) => [...s, ...texts.map((text) => ({ id: ++next.current, text }))]);
  const ask = (to: Step, ...texts: string[]) => {
    setStep(to);
    setValue('');
    say(...texts);
    box.current?.focus();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const typed = step === 'key' ? value.trim() : value;
    if (!typed || busy) return;
    if (step === 'key') {
      setRecoveryKey(typed);
      return ask('newPin', 'Now type a new PIN for it below.');
    }
    if (step === 'newPin' && typed.length < MIN_PIN_LENGTH) return ask('newPin', `Use at least ${MIN_PIN_LENGTH} characters for the new PIN.`);
    setBusy(true);
    try {
      if (step === 'pin') {
        const result = await locks.tryUnlock(vault, typed);
        setValue('');
        if (result === 'wrong') say("That PIN isn't right.");
        if (result === 'throttled') say('Too many tries. Wait 30 seconds and try again.');
      } else if (member) {
        await crypt.askForKey(vault, typed);
        setValue('');
      } else if (!(await crypt.recover(vault, recoveryKey, typed))) {
        ask('key', "That recovery key isn't right. Type it again below.");
      }
    } catch {
      ask(step, "Couldn't set a new PIN. Try again.");
    } finally {
      setBusy(false);
      box.current?.focus();
    }
  };

  const useFingerprint = async () => {
    menu.close();
    if (credential && (await verifyBiometric(credential)) && (await locks.unlockWithDevice(vault))) return;
    say("Fingerprint didn't work. Use your PIN.");
  };

  const forgot = () => {
    menu.close();
    setRecoveryKey('');
    if (member) ask('newPin', 'Your PIN held your copy of its key. With a new one, you ask its owner again, and see nothing in it until they let you in once more.', 'Type a new PIN below.');
    else ask('key', 'Type your recovery key below: the one shown when this vault was encrypted.');
  };

  const options =
    step === 'pin'
      ? [credential && { label: 'Use fingerprint', icon: 'lock' as const, run: () => void useFingerprint() }, vault.encryption && { label: 'Forgot PIN?', icon: 'undo' as const, run: forgot }].filter((o) => !!o)
      : [
          {
            label: 'Use my PIN',
            icon: 'lock' as const,
            run: () => {
              menu.close();
              setRecoveryKey('');
              ask('pin', 'Type its PIN below to open it.');
            },
          },
        ];
  // A new PIN that would encrypt it, when it could be found soon by trying every one like it, as setting one warns.
  const weak = step === 'newPin' && !member ? pinFoundWithin(value) : null;

  return (
    <>
      <div className="stream locked-vault">
        <Said text={`${vault.hidden ? 'This' : vault.name} is locked. Type its PIN below to open it.`} />
        {said.map((s) => (
          <Said key={s.id} text={s.text} alert />
        ))}
        {weak && <Said text={`Anyone with a copy of the server’s data could find a PIN like this in ${weak}, by trying them all. A longer one, or a few words, keeps the vault safe for years.`} />}
      </div>
      <div className="journal-dock">
        <form className="composer" onSubmit={(e) => void submit(e)}>
          <div className="composer__plus" ref={menu.root}>
            <button
              type="button"
              className="composer__kind"
              aria-haspopup={options.length ? 'menu' : undefined}
              aria-expanded={options.length ? !!menu.open : undefined}
              aria-label="Unlock"
              title="Unlock"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => (options.length ? menu.toggle(e) : box.current?.focus())}
            >
              <Icon name="lock" size={20} />
            </button>
            {menu.open && (
              <div className="style-menu style-menu--up composer__menu" role="menu">
                <div className="style-menu__group">
                  {options.map((o) => (
                    <button key={o.label} type="button" role="menuitem" className="composer__menu-item" onMouseDown={(e) => e.preventDefault()} onClick={o.run}>
                      <Icon name={o.icon} size={18} />
                      <span>{o.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          {step === 'key' ? (
            <input
              ref={box}
              className="composer__field"
              value={value}
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              aria-label="Recovery key"
              enterKeyHint="next"
              onChange={(e) => setValue(e.target.value)}
            />
          ) : (
            <PinInput
              ref={box}
              key={step}
              className="composer__pin"
              value={value}
              autoFocus
              aria-label={step === 'pin' ? 'PIN' : 'New PIN'}
              enterKeyHint="done"
              onChange={(e) => setValue(e.target.value)}
            />
          )}
          {value && (
            <button type="submit" className="composer__send" aria-label={step === 'key' ? 'Next' : step === 'pin' ? 'Unlock' : member ? 'Set PIN and ask' : 'Unlock and set PIN'} disabled={busy}>
              <Icon name="send" size={20} />
            </button>
          )}
        </form>
      </div>
    </>
  );
}

/** One thing the locked vault says, as an entry. */
function Said({ text, alert }: { text: string; alert?: boolean }) {
  return (
    <div className="stream__item">
      <div className="bubble" role="article">
        <span className="bubble__lines" role={alert ? 'alert' : undefined}>
          {text}
        </span>
      </div>
    </div>
  );
}
