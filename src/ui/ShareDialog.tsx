import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { useBackToClose } from './backStack';
import { canPostWithRole, isFeedSpace } from '../domain/chatSettings';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { count } from '../domain/plural';
import { displayTitle } from '../domain/content';
import type { Card } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { SyncOffline } from '../sync/engine';
import { createPublicLink, deletePublicLink, fetchCardShares, shareCard, unshareCard, type CardShares, type ShareRole } from '../sync/http';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useToast } from './Toast';
import { usePermissions } from './viewOnly';

const ROLE_LABEL: Record<ShareRole, string> = { view: 'Can view', comment: 'Can comment', edit: 'Can edit' };
const EXPIRY = [
  { label: 'Never expires', days: null },
  { label: 'Expires in 1 day', days: 1 },
  { label: 'Expires in 7 days', days: 7 },
  { label: 'Expires in 30 days', days: 30 },
];

const people = (n: number) => count(n, 'person', 'people');

function RoleSelect({
  value,
  onChange,
  label,
  disabled,
  style,
}: {
  value: ShareRole;
  onChange: (role: ShareRole) => void;
  label: string;
  disabled?: boolean;
  style?: CSSProperties;
}) {
  return (
    <select value={value} aria-label={label} disabled={disabled} style={style} onChange={(e) => onChange(e.target.value as ShareRole)}>
      {(['view', 'comment', 'edit'] as const).map((r) => (
        <option key={r} value={r}>
          {ROLE_LABEL[r]}
        </option>
      ))}
    </select>
  );
}

/** Share one card with people, with another vault's members, or with anyone who has a link. */
export function ShareDialog({ card, onClose }: { card: Card; onClose: () => void }) {
  useBackToClose(onClose);
  const { vaults, locked, engine } = useCards();
  const may = usePermissions();
  const toast = useToast();
  const dialog = useRef<HTMLDivElement>(null);
  const [shares, setShares] = useState<CardShares | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [emailRole, setEmailRole] = useState<ShareRole>('view');
  const [target, setTarget] = useState('');
  const [vaultRole, setVaultRole] = useState<ShareRole>('view');
  const [expiry, setExpiry] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const cardIdRef = useRef(card.id);
  cardIdRef.current = card.id;

  const canShare = may(card).share && !locked.has(card.vaultId);
  const home = vaults.find((v) => v.id === card.vaultId);
  const isPrivate = home?.lock === 'pin';
  const [confirmed, setConfirmed] = useState(!isPrivate);
  const others = vaults.filter(
    (v) =>
      v.id !== card.vaultId &&
      !v.encryption &&
      !v.withheld &&
      !locked.has(v.id) &&
      !v.id.startsWith('reports-') &&
      !isFeedSpace(v) &&
      canPostWithRole(v.role, v.chat),
  );
  const chosen = others.find((v) => v.id === target);

  // Auto-close immediately if View-Only is turned on, the space locks, or sharing permissions are revoked.
  useEffect(() => {
    if (!canShare) onClose();
  }, [canShare, onClose]);

  useEffect(() => {
    let live = true;
    setShares(null);
    setProblem(null);
    setConfirmed(!isPrivate);
    setTarget('');
    fetchCardShares(card.id).then(
      (next) => live && setShares(next),
      (err: unknown) =>
        live &&
        setProblem(err instanceof SyncOffline ? 'Sharing needs a connection.' : "This card can't be shared until it has synced."),
    );
    return () => {
      live = false;
    };
  }, [card.id, isPrivate]);

  const backdrop = useBackdropClose(onClose);
  useDialogFocus(dialog);
  // Move initial focus off the header "Done" button onto the dialog container itself so opening never shows a focus
  // ring on "Done" or triggers mobile soft-keyboard pop-up while preserving trigger-focus restoration on close.
  useEffect(() => {
    const el = dialog.current;
    if (el && document.activeElement?.closest('.dialog__head')) {
      el.focus({ preventScroll: true });
    }
  }, []);
  useEscapeToClose(onClose);

  const run = async (work: () => Promise<CardShares>, done?: string) => {
    if (busyRef.current || !canShare) return false;
    busyRef.current = true;
    setBusy(true);
    const activeCardId = card.id;
    try {
      const next = await work();
      if (cardIdRef.current === activeCardId) setShares(next);
      // Brings the new list of what's shared into which vault, so the card shows there straight away.
      void engine.sync();
      if (done) toast(done);
      return true;
    } catch (err) {
      toast(err instanceof SyncOffline ? 'Sharing needs a connection.' : "That didn't work. Try again.");
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const addPerson = async (e: FormEvent) => {
    e.preventDefault();
    const activeCardId = card.id;
    if (email.trim() && (await run(() => shareCard(activeCardId, { email: email.trim() }, emailRole))) && cardIdRef.current === activeCardId) {
      setEmail('');
    }
  };

  const addVault = async () => {
    if (!chosen) return;
    const activeCardId = card.id;
    if ((await run(() => shareCard(activeCardId, { vault_id: chosen.id }, vaultRole), `Shared with ${chosen.name}`)) && cardIdRef.current === activeCardId) {
      setTarget('');
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast("Couldn't copy. Select the link and copy it yourself.");
    }
  };

  const linkUrl = (token: string) => `${location.origin}/s/${token}`;
  const title = displayTitle(card);

  return (
    <div className="dialog-backdrop" {...backdrop}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Share ${title}`}
        tabIndex={-1}
        ref={dialog}
        onKeyDown={(e) => {
          if (e.key === 'Tab' && e.shiftKey && document.activeElement === dialog.current) {
            const controls = [
              ...(dialog.current?.querySelectorAll<HTMLElement>(
                'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
              ) ?? []),
            ].filter((el) => !el.closest('[inert], [aria-hidden="true"]') && el.getClientRects().length > 0);
            const last = controls[controls.length - 1];
            if (last) {
              e.preventDefault();
              last.focus();
            }
          }
        }}
      >
        <div className="dialog__head">
          <h2>Share “{title}”</h2>
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Done
          </button>
        </div>
        {home && (
          <p className="prose-note">
            This card is in {home.name}
            {home.members && home.members > 1 ? ` (${people(home.members)})` : ''}. Sharing it doesn't share the cards it links to.
          </p>
        )}
        {problem && <p className="lock-panel__error">{problem}</p>}
        {isPrivate && !confirmed && (
          <div className="dialog__warn">
            <p>This card is in a private space. Whoever you share it with can read it without your PIN.</p>
            <button type="button" className="btn" onClick={() => setConfirmed(true)}>
              I understand, continue
            </button>
          </div>
        )}

        {shares && confirmed && (
          <>
            <h3>People</h3>
            <form className="share-form" onSubmit={(e) => void addPerson(e)}>
              <input className="text-input" type="email" value={email} placeholder="Email address" aria-label="Email address" disabled={busy} onChange={(e) => setEmail(e.target.value)} />
              <RoleSelect value={emailRole} onChange={setEmailRole} label="Access for this person" disabled={busy} />
              <button type="submit" className="btn btn--primary" disabled={busy || !email.trim()}>
                Share
              </button>
            </form>
            <ul className="share-list">
              {shares.people.map((p) => (
                <li key={p.user_id}>
                  <span>
                    {p.name} <span className="muted">{p.email}</span>
                  </span>
                  <RoleSelect value={p.role} label={`Access for ${p.name}`} disabled={busy} onChange={(r) => void run(() => shareCard(card.id, { email: p.email }, r))} />
                  <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void run(() => unshareCard(card.id, 'user', p.user_id))}>
                    Remove
                  </button>
                </li>
              ))}
              {shares.invites.map((i) => (
                <li key={i.email}>
                  <span>
                    {i.email} <span className="muted">invited, sees it after signing up</span>
                  </span>
                  <RoleSelect value={i.role} label={`Access for ${i.email}`} disabled={busy} onChange={(r) => void run(() => shareCard(card.id, { email: i.email }, r))} />
                  <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void run(() => unshareCard(card.id, 'invite', i.email))}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>

            {(others.length > 0 || shares.vaults.length > 0) && (
              <>
                <h3>A space's members</h3>
                {others.length > 0 && (
                  <>
                    <div className="share-form">
                      <select
                        value={target}
                        aria-label="Space to share with"
                        disabled={busy}
                        style={{ flex: '1 1 200px', minWidth: 0 }}
                        onChange={(e) => setTarget(e.target.value)}
                      >
                        <option value="">Choose a space</option>
                        {others.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                            {v.members ? ` (${people(v.members)})` : ''}
                          </option>
                        ))}
                      </select>
                      <RoleSelect
                        value={vaultRole}
                        onChange={setVaultRole}
                        label="Access for the space's members"
                        disabled={busy}
                        style={{ flex: '1 1 120px', minWidth: 0 }}
                      />
                      {!chosen && (
                        <button type="button" className="btn btn--primary" disabled>
                          Add
                        </button>
                      )}
                    </div>
                    {chosen && (
                      <div className="dialog__warn">
                        <p>
                          This card is in {home?.name}
                          {home?.members ? ` (${people(home.members)})` : ''}. Share it with {chosen.name}
                          {chosen.members ? ` (${people(chosen.members)})` : ''}?
                        </p>
                        <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void addVault()}>
                          Share with {chosen.name}
                        </button>
                      </div>
                    )}
                  </>
                )}
                <ul className="share-list">
                  {shares.vaults.map((v) => {
                    const local = vaults.find((x) => x.id === v.vault_id);
                    if (local?.hidden && locked.has(v.vault_id)) return null;
                    const shownName = local ? resolveLockedDisplay(local, locked.has(local.id)).name : v.name;
                    return (
                      <li key={v.vault_id}>
                        <span>
                          {shownName} <span className="muted">{people(v.members)}</span>
                        </span>
                        {/* Only a writable, unlocked, unencrypted space the sharer is in can have its role changed; others stay revocable. */}
                        {others.some((own) => own.id === v.vault_id) ? (
                          <RoleSelect value={v.role} label={`Access for ${shownName}'s members`} disabled={busy} onChange={(r) => void run(() => shareCard(card.id, { vault_id: v.vault_id }, r))} />
                        ) : (
                          <span className="muted">{ROLE_LABEL[v.role]}</span>
                        )}
                        <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void run(() => unshareCard(card.id, 'vault', v.vault_id))}>
                          Remove
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}

            <h3>Anyone with the link</h3>
            <p className="prose-note">Read only. The link isn't listed anywhere, and you can turn it off.</p>
            <div className="share-form">
              <select value={expiry} aria-label="Link expiry" disabled={busy} onChange={(e) => setExpiry(Number(e.target.value))}>
                {EXPIRY.map((x, i) => (
                  <option key={x.label} value={i}>
                    {x.label}
                  </option>
                ))}
              </select>
              <button type="button" className="btn" disabled={busy} onClick={() => void run(() => createPublicLink(card.id, EXPIRY[expiry].days), 'Link created')}>
                Create link
              </button>
            </div>
            <ul className="share-list">
              {shares.links.map((l) => (
                <li key={l.token}>
                  <input className="text-input" readOnly value={linkUrl(l.token)} aria-label="Public link" onFocus={(e) => e.target.select()} />
                  <span className="muted">{l.expires_at ? `Until ${new Date(l.expires_at).toLocaleDateString()}` : 'No expiry'}</span>
                  <button type="button" className="btn btn--quiet" onClick={() => void copy(linkUrl(l.token))}>
                    Copy
                  </button>
                  <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void run(() => deletePublicLink(card.id, l.token), 'Link turned off')}>
                    Turn off
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
