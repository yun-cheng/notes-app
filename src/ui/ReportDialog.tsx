import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { detailsText, REPORT_KINDS, REPORT_SHOTS, REPORT_WORDS, type ReportDetails, type ReportKind } from '../domain/reports';
import { askForReport, lookForReports, sendOrKeep, sendWaiting, useAskedReport, type Asked } from '../state/reports';
import { useServices } from '../state/CardsContext';
import { plainPage } from '../state/trail';
import { useBackToClose } from './backStack';
import { FeedbackButton } from './FeedbackButton';
import { useReportKeys } from './reportKeys';
import { parseFilter } from '../domain/stream';
import { APP_VERSION, appPlatform, markReportAccountSwitch, reportDetails } from './reportDetails';
import { toSend, type Shot } from './screenshots';
import { ShotsField, useAddShots } from './Shots';
import { isSidebarHidden } from './sidebarState';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';

/** What's written and not sent, scoped per account while the tab is open so switching accounts never leaks drafts. */
const drafts = new Map<string, { body: string; shots: Shot[] }>();

const ASKS: Record<ReportKind, string> = {
  bug: 'What went wrong, and what did you expect? What you did just before helps most.',
  idea: 'What would you like the app to do, and what would it help you with?',
};

/** The report form, wherever it's asked for, with the reports that wait for a connection, and what's new in the sent ones. */
export function ReportHost() {
  const asked = useAskedReport();
  const { repo, accountId } = useServices();
  const toast = useToast();
  const prevAccountRef = useRef(accountId);

  useEffect(() => {
    if (prevAccountRef.current !== accountId) {
      prevAccountRef.current = accountId;
      markReportAccountSwitch();
      askForReport(null);
    }
  }, [accountId]);

  useEffect(() => {
    let active = true;
    const ABORTED = new Error('account switched');
    // Guard offline outbox draining so switching accounts immediately aborts before uploading another queued report under Account B.
    const guardedRepo = {
      getMeta: async (key: string) => {
        if (!active) throw ABORTED;
        return repo.getMeta(key);
      },
      setMeta: async (key: string, value: unknown) => {
        if (!active) throw ABORTED;
        await repo.setMeta(key, value);
      },
    };
    const look = () => {
      if (!active || document.visibilityState !== 'visible' || !navigator.onLine) return;
      void lookForReports(accountId);
      void sendWaiting(guardedRepo)
        .then((sent) => {
          if (!active || !sent) return;
          toast(sent === 1 ? 'Your report was sent' : `Your ${sent} reports were sent`);
          void lookForReports(accountId, true);
        })
        .catch(() => {});
    };
    look();
    window.addEventListener('online', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      active = false;
      window.removeEventListener('online', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, [accountId, repo, toast]);

  return createPortal(asked ? <ReportDialog key={accountId} asked={asked} /> : <FeedbackButton />, document.body);
}

/** The space the page shows, and how the account and sync are doing, in numbers. */
function useAccountFacts() {
  const { latest, engine, photos } = useServices();
  return () => {
    const { vaults, locked, index, unsynced } = latest();
    // Exclude locked hidden spaces from all report counts and page metadata to preserve plausible deniability.
    const visibleVaults = vaults.filter((v) => !(v.hidden && locked.has(v.id)));
    const visibleVaultIds = new Set(visibleVaults.map((v) => v.id));
    const hiddenVaultIds = new Set(vaults.filter((v) => v.hidden).map((v) => v.id));
    const pathVaultMatch = /^\/vault\/([^/?#]+)/.exec(location.pathname);
    const activeVaultId = parseFilter(new URLSearchParams(location.search)).vaultId ?? pathVaultMatch?.[1];
    const here = activeVaultId ? vaults.find((v) => v.id === activeVaultId) : undefined;
    const hidePageSpace = !!here?.hidden;
    const disguiseLocked = !!here && locked.has(here.id) && here.locked_display?.style === 'disguise';
    let address = plainPage(location.pathname, location.search);
    if (hidePageSpace || address === '/vaults/hidden' || (activeVaultId && hiddenVaultIds.has(activeVaultId))) {
      address = address.startsWith('/vaults') ? '/vaults' : '/journal';
    }
    const sync = engine.getStatus();
    const uploads = photos.getState();
    return {
      hiddenVaultIds,
      more: {
        Page: {
          address,
          'sidebar hidden': isSidebarHidden(),
          ...(here &&
            !hidePageSpace && {
              space: [
                here.role ?? 'owner',
                (here.members ?? 1) > 1 ? 'shared' : 'not shared',
                disguiseLocked ? 'private' : here.encryption ? 'encrypted' : 'not encrypted',
                disguiseLocked ? 'disguised' : here.lock === 'pin' ? (locked.has(here.id) ? 'locked' : 'unlocked') : 'no PIN',
              ].join(', '),
            }),
        },
        Account: {
          spaces: visibleVaults.length,
          'shared spaces': visibleVaults.filter((v) => (v.members ?? 1) > 1).length,
          'encrypted spaces': visibleVaults.filter((v) => v.encryption).length,
          'locked now': [...locked].filter((id) => visibleVaultIds.has(id)).length,
          'entries and tags': index.live.length,
        },
        Sync: {
          state: sync.state,
          'last synced': sync.lastSyncedAt ? `${Math.round((Date.now() - sync.lastSyncedAt) / 1000)}s before` : 'not since opening',
          'changes not sent': unsynced.getIds().size,
          'photos waiting': uploads.pending,
          ...(uploads.problem && { 'photo problem': String(uploads.problem) }),
        },
      },
    };
  };
}

function ReportDialog({ asked }: { asked: Asked }) {
  const { repo, accountId, latest } = useServices();
  const toast = useToast();
  const navigate = useNavigate();
  const facts = useAccountFacts();
  const savedDraft = drafts.get(accountId);
  const [kind, setKind] = useState(asked.kind);
  const [body, setBody] = useState(savedDraft?.body ?? '');
  const [shots, setShots] = useState<Shot[]>(savedDraft?.shots ?? []);
  const [details, setDetails] = useState<ReportDetails | null>(null);
  const [include, setInclude] = useState(true);
  const [screen, setScreen] = useState<Shot | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { add, handlers } = useAddShots(shots, setShots);
  // One report however often Send is pressed: the server keeps one of each.
  const clientId = useRef(crypto.randomUUID());
  const mountedRef = useRef(true);
  const sendingRef = useRef(false);
  const addedScreenIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const close = () => {
    if (sendingRef.current) return;
    askForReport(null);
  };
  const backdrop = useBackdropClose(close);
  useBackToClose(close, true, { global: true });

  // The page's own picture is of this time only: another report has its own.
  useEffect(() => {
    drafts.set(accountId, { body, shots: shots.filter((s) => s.id !== screen?.id) });
  }, [accountId, body, shots, screen]);

  useEffect(() => {
    let live = true;
    // With a private/encrypted/hidden space open, what's on screen may be from it: the picture is offered, not added.
    const { vaults, locked } = latest();
    const openPrivate = vaults.some((v) => (v.encryption || v.lock === 'pin' || v.hidden) && !locked.has(v.id));
    void asked.screen?.then((shot) => {
      if (!live || !shot) return;
      setScreen(shot);
      if (!openPrivate && addedScreenIdRef.current !== shot.id) {
        addedScreenIdRef.current = shot.id;
        setShots((now) => (now.length < REPORT_SHOTS && !now.some((s) => s.id === shot.id) ? [shot, ...now] : now));
      }
    });
    return () => {
      live = false;
    };
  }, [asked, latest]);

  // As things were when the form was opened, not once it's written.
  useEffect(() => {
    let live = true;
    const { more, hiddenVaultIds } = facts();
    void reportDetails(more, { hiddenVaultIds })
      .then((d) => {
        if (live) setDetails(d);
      })
      .catch(() => {
        if (live) setDetails({ facts: {}, trail: [] });
      });
    return () => {
      live = false;
    };
  }, []);

  const send = async () => {
    if (!body.trim() || sendingRef.current || (include && !details)) return;
    sendingRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const preparedShots = await toSend(shots);
      if (!mountedRef.current) {
        sendingRef.current = false;
        return;
      }
      const went = await sendOrKeep(repo, {
        client_id: clientId.current,
        kind,
        body: body.trim(),
        details: include ? details : null,
        platform: appPlatform(),
        version: APP_VERSION,
        shots: preparedShots,
      });
      drafts.delete(accountId);
      if (!mountedRef.current) return;
      setBody('');
      setShots([]);
      sendingRef.current = false;
      setBusy(false);
      askForReport(null);
      if (went === 'kept') toast("Saved on this device. It's sent once you're connected.");
      else {
        toast('Sent. Thank you!', { action: { label: 'See it', run: () => void navigate('/feedback') } });
        void lookForReports(accountId, true);
      }
    } catch (err) {
      sendingRef.current = false;
      if (mountedRef.current) {
        setProblem(err instanceof Error ? err.message : "That didn't go through. Try again.");
        setBusy(false);
      }
    }
  };

  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  useReportKeys(close, (e) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    void send();
  });

  return (
    <div className="dialog-backdrop report no-snapshot" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} className="dialog" role="dialog" aria-modal="true" aria-label="Send feedback" {...handlers}>
        <div className="dialog__head">
          <h2>Send feedback</h2>
          <button type="button" className="btn btn--quiet" disabled={busy} onClick={close}>
            Cancel
          </button>
        </div>
        <div className="segmented report__kind" role="group" aria-label="What it is">
          {(Object.keys(REPORT_KINDS) as ReportKind[]).map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
              {REPORT_KINDS[k]}
            </button>
          ))}
        </div>
        <textarea
          className="text-input report__words"
          autoFocus
          rows={5}
          maxLength={REPORT_WORDS}
          value={body}
          placeholder={ASKS[kind]}
          aria-label={kind === 'bug' ? 'What went wrong' : 'Your suggestion'}
          onChange={(e) => setBody(e.target.value)}
        />
        <ShotsField shots={shots} setShots={setShots} add={add} screen={screen} />
        <label className="check-row">
          <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
          <span>Include details about the app and this device</span>
        </label>
        {include && details && (
          <details className="report__details">
            <summary>See what's included</summary>
            <p className="prose-note">Your device and settings, the pages and buttons used just before, and errors. Not what's in your notes.</p>
            <pre>{detailsText(details)}</pre>
          </details>
        )}
        {problem && <p className="lock-panel__error">{problem}</p>}
        <div className="report__foot">
          <p className="prose-note">Goes to the person who runs this app, with your name and email, and may be read by their AI coding assistant.</p>
          <button type="button" className="btn btn--primary" disabled={!body.trim() || busy || (include && !details)} onClick={() => void send()}>
            {busy ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
