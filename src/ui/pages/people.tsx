import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isMemberCopy } from '../../crypto/vaultKeys';
import { useNavigate } from 'react-router';
import type { Vault } from '../../domain/types';
import { useCards } from '../../state/CardsContext';
import { SyncOffline } from '../../sync/engine';
import {
  addVaultMember,
  cancelVaultInvite,
  createVaultInviteLink,
  fetchVaultInviteLinks,
  fetchVaultPeople,
  removeVaultMember,
  revokeVaultInviteLink,
  updateVaultMemberRole,
} from '../../sync/http';
import type { VaultInviteLink, VaultPeople } from '../../sync/protocol';
import { formatDate } from '../../domain/dates';
import { canManageRole, isVaultAdmin, type MemberRole } from '../../domain/chatSettings';
import { Empty, Section } from '../components';
import { SettingToggle } from '../DisplaySection';
import { PersonAvatar } from '../Avatar';
import { writeClipboard } from '../entryActions';
import { joinLink } from '../paths';
import { useToast } from '../Toast';
import { PinInput } from '../PinInput';
import { useVaultEncryption } from '../useVaultEncryption';
import { KeyCode, VaultKeyCode } from '../KeyCode';

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', editor: 'Can edit', viewer: 'Can view and comment' } as const;

/** Who can see a vault. Owners and admins manage people; anyone else can leave. */
export function VaultPeopleSection({ vault }: { vault: Vault }) {
  const { engine, accountId, keyring } = useCards();
  const toast = useToast();
  const navigate = useNavigate();
  const [people, setPeople] = useState<VaultPeople | null>(null);
  const [offline, setOffline] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('editor');
  const [addingPerson, setAddingPerson] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const vaultIdRef = useRef(vault.id);
  vaultIdRef.current = vault.id;
  const myRole = vault.role ?? 'owner';
  const owner = myRole === 'owner';
  const admin = !vault.withheld && isVaultAdmin(myRole);
  const encrypted = !!vault.encryption;
  const vaultKey = keyring.key(vault.id);

  // Again once this account's own place in it changes: a PIN set, a key asked for or given.
  const mine = `${vault.withheld}|${vault.lock}|${vault.encryption && isMemberCopy(vault.encryption) ? (vault.encryption.member?.public ?? '') : ''}`;
  useEffect(() => {
    let live = true;
    setOffline(false);
    fetchVaultPeople(vault.id).then(
      (res) => {
        if (!live) return;
        setPeople(res);
        setOffline(false);
      },
      () => {
        if (live) setOffline(true);
      },
    );
    return () => {
      live = false;
    };
  }, [vault.id, mine]);

  const run = async (work: () => Promise<VaultPeople | { ok: true }>, done?: string) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    const activeVaultId = vault.id;
    try {
      const result = await work();
      if (vaultIdRef.current === activeVaultId && 'members' in result) {
        setPeople(result);
        setOffline(false);
      }
      if (done) toast(done);
      void engine.sync();
      return true;
    } catch (err) {
      toast(err instanceof SyncOffline ? 'Connect to the internet to change who can see this space.' : "That didn't work. Check the address and try again.");
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const address = email.trim();
    if (!address) return;
    const count = (people?.members.length ?? 1) + (people?.invites.length ?? 0);
    // Their lock is their own: a vault locked by the owner's PIN alone is open to them unless the owner asks for theirs.
    const unlocked = vault.lock === 'pin' && !vault.members_need_pin && !encrypted ? ' They won’t need your PIN to see it.' : '';
    const once = encrypted ? ' once you let them in' : '';
    const places = vault.chat?.sharePlaces ? ' They’ll see where your photos were taken.' : ' Where your photos were taken stays yours.';
    if (count === 1 && !confirm(`Everything in ${vault.name} will be visible to ${address}${once}.${unlocked}${places} Share it?`)) return;
    if (await run(() => addVaultMember(vault.id, address, role))) {
      setEmail('');
      setAddingPerson(false);
    }
  };

  const leave = async () => {
    if (!confirm(`Leave ${vault.name}? Its cards will be removed from your devices.`)) return;
    if (await run(() => removeVaultMember(vault.id, accountId), `You left ${vault.name}`)) void navigate('/vaults', { replace: true });
  };

  return (
    <Section title="People">
      {offline && <Empty>Connect to the internet to see who can see this space.</Empty>}
      {people && (
        <div className="list">
          {people.members.map((m) => {
            const isSelf = m.isYou || m.user_id === accountId;
            const canManageMember = !vault.withheld && !isSelf && canManageRole(myRole, m.role);
            return (
              <div className="row" key={m.user_id}>
                <PersonAvatar id={m.user_id} name={m.name} picture={m.picture} size={32} />
                <span className="row__body">
                  <span className="row__title">
                    {m.name}
                    {isSelf ? ' (you)' : ''}
                    {m.anonymous && <span className="chip chip--subtle">Anonymous</span>}
                  </span>
                  <span className="row__preview">
                    {m.anonymous ? `Anonymous · ${ROLE_LABEL[m.role]}` : `${m.email} · ${ROLE_LABEL[m.role]}`}
                    {vault.members_need_pin && !encrypted && m.role !== 'owner' && !m.locked ? ' · No PIN yet, so sees nothing in it' : ''}
                    {encrypted && m.role !== 'owner' && !m.key && ' · Hasn’t set a PIN to ask for its key, so sees nothing in it'}
                    {encrypted && m.key && !m.key.given && ' · Asked for its key'}
                  </span>
                  {owner && m.key && !m.key.given && <LetIn vault={vault} person={m} onDone={setPeople} />}
                </span>
                {canManageMember && (
                  <span className="member-actions">
                    <select
                      aria-label={`Role for ${m.name}`}
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => {
                        const nextRole = e.target.value as MemberRole;
                        void run(() => updateVaultMemberRole(vault.id, m.user_id, nextRole), `${m.name}: ${ROLE_LABEL[nextRole]}`);
                      }}
                    >
                      {owner && <option value="admin">Admin</option>}
                      <option value="editor">Can edit</option>
                      <option value="viewer">Can view and comment</option>
                    </select>
                    <button type="button" className="btn" disabled={busy} onClick={() => void run(() => removeVaultMember(vault.id, m.user_id), `Removed ${m.name}`)}>
                      Remove
                    </button>
                  </span>
                )}
              </div>
            );
          })}
          {people.invites.map((i) => (
            <div className="row" key={i.email}>
              <span className="row__body">
                <span className="row__title">{i.email}</span>
                <span className="row__preview">Invited · {ROLE_LABEL[i.role]} · joins when they first sign in</span>
              </span>
              {!vault.withheld && canManageRole(myRole, i.role) && (
                <button type="button" className="btn" disabled={busy} onClick={() => void run(() => cancelVaultInvite(vault.id, i.email))}>
                  Cancel
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {admin && people && (
        addingPerson ? (
          <form className="share-form vault-gap" onSubmit={(e) => void add(e)}>
            <input className="text-input" type="email" value={email} placeholder="Email address" aria-label="Email address to share with" autoFocus onChange={(e) => setEmail(e.target.value)} />
            <select value={role} aria-label="Role" onChange={(e) => setRole(e.target.value as MemberRole)}>
              {owner && <option value="admin">Admin</option>}
              <option value="editor">Can edit</option>
              <option value="viewer">Can view and comment</option>
            </select>
            <button type="submit" className="btn btn--primary" disabled={busy || !email.trim()}>
              Share
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setAddingPerson(false);
                setEmail('');
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <div className="button-row vault-gap">
            <button type="button" className="btn" onClick={() => setAddingPerson(true)}>
              Share with someone
            </button>
          </div>
        )
      )}
      {admin && people && !vault.id.startsWith('reports-') && <InviteLinksBlock vault={vault} />}
      {encrypted && vaultKey && (people?.members.length ?? 0) > 1 && (
        <div className="vault-gap">
          <p className="prose-note">
            Its key’s code here is <VaultKeyCode vaultKey={vaultKey} vaultId={vault.id} />
          </p>
          <p className="prose-note">
            Everyone let in sees the same code on this page. Compare it once with {owner ? 'each of them' : 'its owner'}: someone who sees another got a key that isn’t this space’s, and what they write in it isn’t safe.
            {owner ? ' Remove them and let them ask again.' : ' Ask for its key again with Forgot PIN? on the lock.'}
          </p>
        </div>
      )}
      {owner && (
        <p className="prose-note vault-gap">
          {encrypted
            ? 'Everyone here sees every card in this space once you let them in: each sets a PIN of their own, which asks you for its key, sealed for them alone. The server never sees it.'
            : `Everyone here sees every card in this space${vault.members_need_pin ? ', once they’ve locked it with a PIN of their own' : ''}. To share just one card, use Share on that card.`}
        </p>
      )}
      {!owner && (
        <button type="button" className="btn vault-gap" disabled={busy} onClick={() => void leave()}>
          Leave this space
        </button>
      )}
    </Section>
  );
}

/** Invite links management block inside Space Settings → People (owners and admins only). */
function InviteLinksBlock({ vault }: { vault: Vault }) {
  const toast = useToast();
  const [links, setLinks] = useState<VaultInviteLink[] | null>(null);
  const [linkRole, setLinkRole] = useState<'editor' | 'viewer'>('editor');
  const [expiresInDays, setExpiresInDays] = useState<string>('7');
  const [maxUses, setMaxUses] = useState<string>('');
  const [allowAnonymous, setAllowAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingTokens, setRevokingTokens] = useState<Set<string>>(() => new Set());
  const revokingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let live = true;
    fetchVaultInviteLinks(vault.id)
      .then((list) => {
        if (live) setLinks(list);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [vault.id]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const res = await createVaultInviteLink(vault.id, {
        role: linkRole,
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
        maxUses: maxUses ? Number(maxUses) : null,
        allowAnonymous: !vault.encryption && allowAnonymous,
      });
      setLinks(res.links);
      setCreating(false);
      const copied = await writeClipboard(joinLink(res.link.token));
      toast(copied ? 'Invite link created and copied' : 'Invite link created');
    } catch (err) {
      toast(err instanceof SyncOffline ? 'Connect to the internet to create an invite link.' : 'Could not create an invite link.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (token: string) => {
    if (revokingRef.current.has(token)) return;
    revokingRef.current.add(token);
    setRevokingTokens(new Set(revokingRef.current));
    try {
      const next = await revokeVaultInviteLink(vault.id, token);
      setLinks(next);
      toast('Invite link revoked');
    } catch (err) {
      toast(err instanceof SyncOffline ? 'Connect to the internet to revoke this link.' : 'Could not revoke that invite link.');
    } finally {
      revokingRef.current.delete(token);
      setRevokingTokens(new Set(revokingRef.current));
    }
  };

  const copy = async (token: string) => {
    const ok = await writeClipboard(joinLink(token));
    toast(ok ? 'Invite link copied' : "Couldn't copy here.");
  };

  return (
    <div className="invite-links vault-gap">
      <div className="setting-value-row">
        <h3 className="invite-links__heading">Invite links</h3>
        {!creating && (
          <button type="button" className="btn" onClick={() => setCreating(true)}>
            Create invite link
          </button>
        )}
      </div>
      {creating && (
        <form className="share-form invite-links__form" onSubmit={(e) => void create(e)}>
          <select value={linkRole} aria-label="Invite link role" onChange={(e) => setLinkRole(e.target.value as 'editor' | 'viewer')}>
            <option value="editor">Can edit</option>
            <option value="viewer">Can view and comment</option>
          </select>
          <select value={expiresInDays} aria-label="Invite link expiration" onChange={(e) => setExpiresInDays(e.target.value)}>
            <option value="1">Expires in 1 day</option>
            <option value="7">Expires in 7 days</option>
            <option value="30">Expires in 30 days</option>
            <option value="">Never expires</option>
          </select>
          <select value={maxUses} aria-label="Invite link limit" onChange={(e) => setMaxUses(e.target.value)}>
            <option value="">Unlimited uses</option>
            <option value="1">1 person</option>
            <option value="5">5 people</option>
            <option value="25">25 people</option>
          </select>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Creating…' : 'Create'}
          </button>
          <button type="button" className="btn btn--quiet" onClick={() => setCreating(false)}>
            Cancel
          </button>
          {!vault.encryption && (
            <div className="invite-links__anon-toggle">
              <SettingToggle
                label="Allow joining anonymously (with an alias)"
                checked={allowAnonymous}
                onChange={setAllowAnonymous}
              />
            </div>
          )}
        </form>
      )}
      {links && links.length > 0 && (
        <div className="list invite-links__list">
          {links.map((l) => {
            const usage = l.maxUses !== null ? `${l.uses}/${l.maxUses} used` : `${l.uses} ${l.uses === 1 ? 'use' : 'uses'}`;
            const expiry =
              l.expiresAt !== null ? `Expires ${formatDate(new Date(l.expiresAt), { month: 'short', day: 'numeric' })}` : 'Never expires';
            return (
              <div className="row" key={l.token}>
                <span className="row__body">
                  <span className="row__title">
                    {ROLE_LABEL[l.role]} · {usage}
                    {l.allowAnonymous && <span className="chip chip--subtle">Anonymous allowed</span>}
                  </span>
                  <span className="row__preview">
                    {expiry} · Created by {l.createdByName}
                  </span>
                </span>
                <span className="member-actions">
                  <button type="button" className="btn" onClick={() => void copy(l.token)}>
                    Copy link
                  </button>
                  <button type="button" className="btn" disabled={revokingTokens.has(l.token)} onClick={() => void revoke(l.token)}>
                    Revoke
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      {(vault.encryption || vault.members_need_pin) && (
        <p className="prose-note">
          People who join via link still need to set their own PIN{vault.encryption ? ' and be let in by the owner' : ''} before seeing entries.
        </p>
      )}
    </div>
  );
}

/**
 * Letting someone into an encrypted vault: the code to compare with the one they see, and the key sealed for them.
 * The key must have been opened by PIN to be sealed, so a vault opened by fingerprint asks for the PIN here.
 */
function LetIn({ vault, person, onDone }: { vault: Vault; person: VaultPeople['members'][number]; onDone: (people: VaultPeople) => void }) {
  const { keyring, engine } = useCards();
  const crypt = useVaultEncryption();
  const toast = useToast();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const needsPin = !keyring.key(vault.id)?.extractable;
  if (!person.key || !vault.encryption || isMemberCopy(vault.encryption)) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const people = await crypt.letIn(vault, person, needsPin ? pin : undefined);
      if (!people) return setError("That PIN isn't right.");
      onDone(people);
      toast(`${person.name} can open ${vault.name} now`);
      // The vault list's count of those waiting comes with the vault.
      void engine.sync();
    } catch (err) {
      setError(err instanceof SyncOffline ? 'Connect to the internet to let them in.' : 'That didn’t work: they may have asked again since. Reload and check the code once more.');
    } finally {
      setPin('');
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <form className="let-in" onSubmit={(e) => void submit(e)}>
      <span className="prose-note">
        Check with {person.name} that they see this code: <KeyCode publicKey={person.key.public} />
      </span>
      <span className="lock-panel__row">
        {needsPin && <PinInput value={pin} placeholder="Your PIN" aria-label={`Your PIN for ${vault.name}`} onChange={(e) => setPin(e.target.value)} />}
        <button type="submit" className="btn btn--primary" disabled={busy || (needsPin && !pin)}>
          Let in
        </button>
      </span>
      {error && <span className="lock-panel__error">{error}</span>}
    </form>
  );
}
