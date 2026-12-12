import { callPresentation } from '../domain/calls';
import { formatClock } from '../domain/dates';
import type { NoteCard } from '../domain/types';
import { useCalls } from '../state/CallContext';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { useEntryMenu } from './EntryMenu';
import { Icon, type IconName } from './Icon';
import { useSelectable } from './selection';

const NO_OPEN = () => undefined;

/** Structured call log card in the chat stream (both app calls and imported Telegram calls). */
export function CallBubble({ note, at, mine }: { note: NoteCard; at: number; mine?: boolean }) {
  const { accountId } = useServices();
  const { startCall, currentCall, busy } = useCalls();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === note.vaultId));
  const locked = useCardsSelect((v) => v.locked.has(note.vaultId));
  const menu = useEntryMenu(note, {});
  const { selected, handlers } = useSelectable(note.id, NO_OPEN, menu.onContextMenu);

  const call = note.call!;
  const outgoing = note.author ? note.author.id === accountId : !!mine;
  const pres = callPresentation(call, outgoing, note.author?.name);
  const isShared = (vault?.members ?? 1) > 1;
  const isTelegram = !!vault?.chat?.telegram;
  const canCallBack = !!vault && (isShared || isTelegram) && !vault.withheld && !locked && !note.archived && !note.deleted;

  const iconName: IconName =
    call.kind === 'video'
      ? 'video'
      : pres.missed
        ? 'phoneMissed'
        : outgoing
          ? 'phoneOutgoing'
          : 'phoneIncoming';

  return (
    <div
      className={`bubble bubble--call${mine ? ' bubble--mine' : ''}${pres.missed ? ' is-missed' : ''}${selected ? ' is-selected' : ''}`}
      role="article"
      aria-current={selected || undefined}
      {...handlers}
    >
      <div className={`call-card__icon${pres.missed ? ' is-missed' : ''}`} aria-hidden="true">
        <Icon name={iconName} size={18} />
      </div>
      <div className="call-card__body">
        <div className="call-card__title">{pres.title}</div>
        <div className="call-card__meta">
          {pres.subtitle && <span>{pres.subtitle}</span>}
          {pres.subtitle && <span aria-hidden="true">·</span>}
          <time dateTime={new Date(at).toISOString()}>{formatClock(at)}</time>
        </div>
      </div>
      {canCallBack && (
        <button
          type="button"
          className="icon-btn call-card__back"
          disabled={busy || !!currentCall}
          aria-label={call.kind === 'video' ? 'Call back with video' : 'Call back'}
          title={isShared ? (call.kind === 'video' ? 'Video call back' : 'Voice call back') : 'Start call & send invite link'}
          onClick={(e) => {
            e.stopPropagation();
            void startCall(note.vaultId, call.kind, isShared ? undefined : { invite: true, postInviteToChat: isTelegram });
          }}
        >
          <Icon name={call.kind === 'video' ? 'video' : 'phone'} size={16} />
        </button>
      )}
      {menu.view}
    </div>
  );
}
