import { useEffect, useRef, useState, type FormEvent } from 'react';
import { biometricKey, verifyBiometric } from '../auth/biometric';
import { isMemberCopy } from '../crypto/vaultKeys';
import { MIN_PIN_LENGTH, pinFoundWithin } from '../domain/pin';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { Icon } from './Icon';
import { PinInput } from './PinInput';
import { usePopover } from './usePopover';
import { useKeyboardLift } from './useKeyboardLift';
import { useVaultEncryption } from './useVaultEncryption';

/**
 * What the box is asking for: the PIN; or, having forgotten it, the recovery key (an owner of an encrypted vault) and
 * then a new PIN (an owner, or a member asking its owner for the key again).
 */
type Step = 'pin' | 'key' | 'newPin';

/**
 * A vault locked by a PIN. Ordinary locked spaces show a clean lock prompt, a padlock indicator, and an Unlock action;
 * disguised or hidden spaces (`locked_display.style === 'disguise'` or `vault.hidden`) stay quiet like an empty
 * journal (no padlock or "is locked" copy) so shoulder-surfers cannot spot the disguise. PINs always render as drawn
 * dots via `PinInput`, and the leading menu holds Fingerprint / Forgot PIN? when relevant.
 */
export function LockedVault({ vault, compact = false }: { vault: Vault; compact?: boolean }) {
  const { locks, repo } = useCards();
  const crypt = useVaultEncryption();
  useKeyboardLift(!compact);
  const [step, setStep] = useState<Step>('pin');
  const [value, setValue] = useState('');
  // The recovery key typed, kept until a new PIN goes with it.
  const [recoveryKey, setRecoveryKey] = useState('');
  const [busy, setBusy] = useState(false);
  // What the vault has said since it showed, oldest first: only on error or explicit recovery.
  const [said, setSaid] = useState<{ id: number; text: string }[]>([]);
  const [credential, setCredential] = useState<string | null>(null);
  const menu = usePopover<HTMLDivElement>();
  const box = useRef<HTMLInputElement>(null);
  const next = useRef(0);
  // A member's copy of an encrypted vault's key has no recovery key: they ask its owner for it again.
  const member = !!vault.encryption && isMemberCopy(vault.encryption);
  // Disguised or hidden spaces stay quiet (no lock banner or padlock icon) so the cover identity isn't blown.
  const discreet = vault.locked_display?.style === 'disguise' || !!vault.hidden;

  useEffect(() => {
    let active = true;
    setStep('pin');
    setValue('');
    setRecoveryKey('');
    setSaid([]);
    setCredential(null);
    void repo.getMeta(biometricKey(vault.id)).then((v) => {
      if (active) setCredential(typeof v === 'string' ? v : null);
    });
    return () => {
      active = false;
    };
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
        ask('pin', 'PIN updated. Waiting for the space owner to let you back in.');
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
    else ask('key', 'Type your recovery key below: the one shown when this space was encrypted.');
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

  const content = (
    <>
      <div className={`stream locked-vault${compact ? ' locked-vault--compact' : ''}`} data-locked-vault={vault.id}>
        {!compact && !discreet && said.length === 0 && !weak && (
          <div className="locked-vault__prompt">
            <span className="locked-vault__icon" aria-hidden="true">
              <Icon name="lock" size={24} />
            </span>
            <p className="locked-vault__title">
              {step === 'key' ? 'Enter your recovery key' : step === 'newPin' ? 'Choose a new PIN' : 'This space is locked'}
            </p>
            <p className="locked-vault__sub">
              {step === 'key'
                ? 'Type the recovery key shown when this space was encrypted.'
                : step === 'newPin'
                  ? 'Type a new PIN below to unlock this space.'
                  : 'Enter your PIN below to unlock.'}
            </p>
          </div>
        )}
        {said.map((s) => (
          <Said key={s.id} text={s.text} alert />
        ))}
        {weak && <Said text={`Anyone with a copy of the server’s data could find a PIN like this in ${weak}, by trying them all. A longer one, or a few words, keeps the space safe for years.`} />}
      </div>
      <div className={compact ? 'locked-vault__dock' : 'journal-dock'}>
        <form className="composer" onSubmit={(e) => void submit(e)}>
          {options.length > 0 || discreet ? (
            <div className="composer__plus" ref={menu.root}>
              <button
                type="button"
                className="composer__kind"
                aria-haspopup={options.length ? 'menu' : undefined}
                aria-expanded={options.length ? !!menu.open : undefined}
                aria-label={options.length ? 'More options' : 'Focus'}
                title={options.length ? 'More options' : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => (options.length ? menu.toggle(e) : box.current?.focus())}
              >
                <Icon name={discreet ? 'plus' : 'lock'} size={discreet ? 20 : 18} />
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
          ) : (
            <span className="composer__lock-mark" aria-hidden="true">
              <Icon name="lock" size={18} />
            </span>
          )}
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
              placeholder="Recovery key"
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
              placeholder={step === 'pin' ? 'PIN' : 'New PIN'}
              aria-label={step === 'pin' ? 'PIN' : 'New PIN'}
              enterKeyHint="done"
              onChange={(e) => setValue(e.target.value)}
            />
          )}
          {(!discreet || value) && (
            <button
              type="submit"
              className="composer__send"
              aria-label={step === 'key' ? 'Next' : step === 'pin' ? 'Unlock' : member ? 'Set PIN and ask' : 'Unlock and set PIN'}
              disabled={busy || !value.trim()}
            >
              <Icon name="send" size={20} />
            </button>
          )}
        </form>
      </div>
    </>
  );

  return compact ? <div className="locked-vault-inline">{content}</div> : content;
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
