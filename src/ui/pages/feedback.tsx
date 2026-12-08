import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatMoment } from '../../domain/dates';
import { detailsText, isResolved, REPORT_KINDS, REPORT_WORDS, statusForReporter, type FullReport, type Report, type ReportKind } from '../../domain/reports';
import { useServices } from '../../state/CardsContext';
import { askForReport, lookForReports, useReportsSummary } from '../../state/reports';
import { SyncHttpError } from '../../sync/engine';
import { answerReport, deleteReport, fetchReport, fetchReports } from '../../sync/http';
import { Empty, Page, Section } from '../components';
import { FeedbackButtonSetting } from '../FeedbackButton';
import { Icon, type IconName } from '../Icon';
import { toSend, type Shot } from '../screenshots';
import { SentShots, ShotsField, useAddShots } from '../Shots';
import { useToast } from '../Toast';

const KIND_ICON: Record<ReportKind, IconName> = { bug: 'alert', idea: 'star' };

/** Sending a problem or suggestion, and the ones this account sent, with the answers. */
export function FeedbackPage() {
  const { accountId } = useServices();
  const summary = useReportsSummary();
  const [reports, setReports] = useState<Report[] | null>(null);
  const [offline, setOffline] = useState(false);

  useEffect(() => void lookForReports(accountId, true), [accountId]);
  // Again each time what's new is looked for, as after sending one.
  useEffect(() => {
    let live = true;
    fetchReports().then(
      (list) => live && (setReports(list), setOffline(false)),
      () => live && setOffline(true),
    );
    return () => {
      live = false;
    };
  }, [accountId, summary]);

  return (
    <Page title="Help and feedback" up="/settings" viewOnly={false}>
      <Section title="Send feedback">
        <p className="prose-note feedback__how">
          To report something you see, press <Icon name="feedback" size={16} /> at the edge of that screen. It adds a picture of it for you. Drag the button if it's in the way.
        </p>
        <FeedbackButtonSetting />
        <div className="button-row">
          <button type="button" className="btn" onClick={() => askForReport({ kind: 'bug' })}>
            Report without a picture
          </button>
          <button type="button" className="btn" onClick={() => askForReport({ kind: 'idea' })}>
            Suggest something
          </button>
        </div>
      </Section>
      <Section title="What you sent">
        {offline && !reports ? (
          <Empty>Connect to the internet to see them.</Empty>
        ) : !reports ? null : !reports.length ? (
          <Empty>Nothing sent yet.</Empty>
        ) : (
          <div className="list">
            {reports.map((r) => (
              <Link key={r.id} className="row row--link" to={`/feedback/${r.id}`}>
                <span className="row__icon" title={REPORT_KINDS[r.kind]}>
                  <Icon name={KIND_ICON[r.kind]} size={18} />
                </span>
                <span className="row__body">
                  <span className="row__title feedback__title">{r.body}</span>
                  <span className="row__preview">
                    {statusForReporter(r.status)} · {formatMoment(r.created_at)}
                  </span>
                </span>
                {r.unread && <span className="new-dot" role="img" aria-label="New" title="New" />}
              </Link>
            ))}
          </div>
        )}
      </Section>
    </Page>
  );
}

/** One report: what was sent and said since, with where it stands. */
export function ReportPage() {
  const { id = '' } = useParams();
  const { accountId } = useServices();
  const toast = useToast();
  const navigate = useNavigate();
  const [report, setReport] = useState<FullReport | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(
    () =>
      fetchReport(id).then(
        (r) => {
          setReport(r);
          // Opening it read what was new.
          void lookForReports(accountId, true);
        },
        (err: unknown) => setProblem(err instanceof SyncHttpError && err.status === 404 ? "This report isn't here. It may have been deleted, or sent from another account." : 'Connect to the internet to see this.'),
      ),
    [id, accountId],
  );
  useEffect(() => {
    setReport(null);
    setProblem(null);
    void load();
  }, [load]);

  const remove = async () => {
    try {
      await deleteReport(report!.id);
      toast('Deleted');
      void lookForReports(accountId, true);
      void navigate('/feedback', { replace: true });
    } catch {
      toast("That couldn't be deleted. Try again.");
    }
  };

  if (!report) {
    return (
      <Page title="Feedback" up="/feedback" viewOnly={false}>
        {problem && <Empty>{problem}</Empty>}
      </Page>
    );
  }
  return (
    <Page title={`${REPORT_KINDS[report.kind]} #${report.id}`} up="/feedback" viewOnly={false}>
      <div className="feedback__meta">
        <span className="chip">{statusForReporter(report.status)}</span>
        <span className="muted">
          {formatMoment(report.created_at)} · {report.platform}
        </span>
      </div>
      <p className="feedback__words">{report.body}</p>
      <SentShots shots={report.shots} />
      {report.details && (
        <details className="report__details">
          <summary>About the app and device</summary>
          <pre>{detailsText(report.details)}</pre>
        </details>
      )}
      <div className="comments">
        {report.messages.map((m) => (
          <article key={m.id} className="comment">
            <header>
              <strong>{m.author === 'reporter' ? 'You' : 'Answer'}</strong> <span className="muted">{formatMoment(m.created_at)}</span>
            </header>
            <p>{m.body}</p>
            <SentShots shots={m.shots} />
          </article>
        ))}
        <AnswerBox key={report.id} report={report} onSent={setReport} />
      </div>
      <div className="button-row feedback__delete">
        {deleting ? (
          <>
            <span className="muted">Delete it for good, with its screenshots?</span>
            <button type="button" className="btn btn--danger" onClick={() => void remove()}>
              Delete
            </button>
            <button type="button" className="btn" onClick={() => setDeleting(false)}>
              Keep
            </button>
          </>
        ) : (
          <button type="button" className="btn btn--quiet" onClick={() => setDeleting(true)}>
            Delete report
          </button>
        )}
      </div>
    </Page>
  );
}

/** More about it, with screenshots. */
function AnswerBox({ report, onSent }: { report: FullReport; onSent: (r: FullReport) => void }) {
  const toast = useToast();
  const [body, setBody] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [busy, setBusy] = useState(false);
  const { add, handlers } = useAddShots(shots, setShots);
  const send = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    try {
      onSent(await answerReport(report.id, { body: body.trim(), shots: await toSend(shots) }));
      setBody('');
      setShots([]);
    } catch (err) {
      toast(err instanceof SyncHttpError ? err.message : 'Connect to the internet to send this.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="feedback__answer" {...handlers}>
      <textarea
        className="text-input report__words"
        rows={3}
        maxLength={REPORT_WORDS}
        value={body}
        placeholder={isResolved(report.status) ? 'Still not right? Say more to open it again' : 'Add something'}
        aria-label="Message"
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <ShotsField shots={shots} setShots={setShots} add={add} />
      <div className="report__foot">
        <button type="button" className="btn btn--primary" disabled={!body.trim() || busy} onClick={() => void send()}>
          {busy ? 'Sending…' : 'Send'}
        </button>
      </div>
    </div>
  );
}
