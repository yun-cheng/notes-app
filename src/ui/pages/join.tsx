import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDate } from '../../domain/dates';
import { useCards } from '../../state/CardsContext';
import { SyncOffline } from '../../sync/engine';
import { acceptInviteLink, previewInviteLink } from '../../sync/http';
import type { InviteLinkPreview } from '../../sync/protocol';
import { Empty, Page } from '../components';
import { Icon } from '../Icon';
import { journalPath } from '../paths';
import { useToast } from '../Toast';

const ROLE_LABEL = { editor: 'Can edit', viewer: 'Can view and comment' } as const;

/** Landing page for a space invite link (`/join/:token`): shows space details and lets the signed-in user join. */
export function JoinPage() {
  const { token } = useParams();
  const { engine, vaults } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const [preview, setPreview] = useState<InviteLinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);

  useEffect(() => {
    if (!token) {
      setError('Invite link not found');
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    previewInviteLink(token)
      .then((info) => {
        if (live) setPreview(info);
      })
      .catch((err) => {
        if (!live) return;
        if (err instanceof SyncOffline) setError('Connect to the internet to open this invite link.');
        else if (err instanceof Error && err.message) setError(err.message);
        else setError('This invite link could not be opened.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [token]);

  const join = async () => {
    if (!token || joining) return;
    setJoining(true);
    setError(null);
    try {
      const res = await acceptInviteLink(token);
      await engine.sync();
      toast(res.alreadyMember ? `You’re already in “${res.vaultName}”` : `Joined “${res.vaultName}”`);
      void navigate(journalPath({ vaultId: res.vaultId }), { replace: true });
    } catch (err) {
      if (err instanceof SyncOffline) setError('Connect to the internet to join this space.');
      else if (err instanceof Error && err.message) setError(err.message);
      else setError('Could not join this space. Try again.');
    } finally {
      setJoining(false);
    }
  };

  // Suppress unused variable warning while keeping `vaults` available if already synced.
  void vaults;

  return (
    <Page title="Join space">
      {loading && <Empty>Checking invite link…</Empty>}
      {!loading && error && (
        <div className="join-card">
          <div className="join-card__icon">
            <Icon name="alert" size={24} />
          </div>
          <h2 className="join-card__title">Can’t join this space</h2>
          <p className="prose-note">{error}</p>
          <div className="join-card__actions">
            <Link className="btn" to="/journal">
              Go to Journal
            </Link>
          </div>
        </div>
      )}
      {!loading && preview && !error && (
        <div className="join-card">
          <div className="join-card__icon">
            <Icon name={preview.encrypted || preview.membersNeedPin ? 'lock' : 'comment'} size={24} />
          </div>
          <h2 className="join-card__title">{preview.vaultName}</h2>
          <p className="join-card__sub">
            Invited by <strong>{preview.inviterName}</strong> · {preview.membersCount}{' '}
            {preview.membersCount === 1 ? 'member' : 'members'}
          </p>
          <div className="join-card__meta">
            <span className="chip">{ROLE_LABEL[preview.role]}</span>
            {preview.remainingUses !== null && (
              <span className="chip">
                {preview.remainingUses === 1 ? '1 spot left' : `${preview.remainingUses} spots left`}
              </span>
            )}
            {preview.expiresAt !== null && (
              <span className="chip">Expires {formatDate(new Date(preview.expiresAt), { month: 'short', day: 'numeric' })}</span>
            )}
          </div>
          {preview.encrypted ? (
            <p className="prose-note">
              This space is end-to-end encrypted. After joining, you’ll set your own PIN and ask the owner to let you in.
            </p>
          ) : preview.membersNeedPin ? (
            <p className="prose-note">
              After joining, you’ll set a PIN of your own before seeing its entries.
            </p>
          ) : null}
          <div className="join-card__actions">
            <button type="button" className="btn btn--primary" disabled={joining} onClick={() => void join()}>
              {joining ? 'Joining…' : `Join “${preview.vaultName}”`}
            </button>
            <Link className="btn btn--quiet" to="/journal">
              Cancel
            </Link>
          </div>
        </div>
      )}
    </Page>
  );
}
