/**
 * Live message delivery client on the web: opens a Server-Sent Events stream (`/api/sync/events`) while the tab is
 * visible and online, triggering an immediate sync whenever another member writes a card or posts a comment.
 */
/** What a stream's `sync` event says is new. */
export interface LiveNews {
  seq: number;
  comments: boolean;
  changed?: boolean;
}

export class LiveSync {
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private backoffMs = 1000;
  /** How long to wait after a sync the stream started failed: kept apart from `backoffMs`, which a hello resets. */
  private failedSyncMs = 1000;
  private lastComments = 0;
  private lastMark: number | null = null;

  constructor(
    private accountId: string,
    private getCursor: () => Promise<number>,
    /**
     * Syncs, and says whether it worked: while it doesn't, the stream comes back slower and slower. Given the newest
     * seq the server has for this account, and whether a comment came since the last one this stream saw.
     */
    private onSync: (news: LiveNews) => Promise<boolean>,
    private shouldConnect: () => boolean = () => true,
  ) {}

  start(): () => void {
    if (typeof EventSource === 'undefined' || typeof window === 'undefined') return () => undefined;
    this.running = true;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') this.resume();
      else this.disconnect();
    };
    const onOnline = () => this.resume();
    const onOffline = () => this.disconnect();

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    if (document.visibilityState === 'visible' && navigator.onLine !== false) void this.connect();

    return () => {
      this.running = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      this.disconnect();
    };
  }

  private resume() {
    if (!this.running || !this.shouldConnect() || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    this.backoffMs = 1000;
    this.clearRetry();
    if (!this.source) void this.connect();
  }

  private clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private disconnect() {
    this.clearRetry();
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  private scheduleReconnect(delayMs: number) {
    if (!this.running || !this.shouldConnect() || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect() {
    if (!this.running || !this.shouldConnect() || this.source || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    let since = 0;
    try {
      since = await this.getCursor();
    } catch {
      this.scheduleReconnect(this.backoffMs);
      return;
    }
    if (!this.running || !this.shouldConnect() || this.source || document.visibilityState !== 'visible') return;
    const params = new URLSearchParams({ account: this.accountId, since: String(since) });
    if (this.lastComments > 0) params.set('commentsSince', String(this.lastComments));
    if (this.lastMark !== null) params.set('markSince', String(this.lastMark));
    const es = new EventSource(`/api/sync/events?${params.toString()}`, { withCredentials: true });
    this.source = es;

    let gotDone = false;
    let handled = false;
    /** Parses what the server sent without advancing `lastComments`/`lastMark` until the sync succeeds. */
    const parsePayload = (ev: Event): LiveNews & { commentsAt: number | null; mark: number | null } => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as { seq?: number; comments?: number; mark?: number; changed?: boolean };
        const commentsAt = typeof data.comments === 'number' ? data.comments : null;
        const mark = typeof data.mark === 'number' ? data.mark : null;
        const comments = commentsAt !== null && commentsAt > this.lastComments;
        return {
          seq: typeof data.seq === 'number' ? data.seq : Number.MAX_SAFE_INTEGER,
          comments,
          ...(data.changed ? { changed: true } : {}),
          commentsAt,
          mark,
        };
      } catch {
        return { seq: Number.MAX_SAFE_INTEGER, comments: true, commentsAt: null, mark: null };
      }
    };

    es.addEventListener('hello', (ev) => {
      const { commentsAt, mark } = parsePayload(ev);
      // Establish baseline on first hello so missed comments/wakeups between reconnects trigger immediately.
      if (this.lastComments === 0 && commentsAt !== null && commentsAt > 0) this.lastComments = commentsAt;
      if (this.lastMark === null && mark !== null) this.lastMark = mark;
    });

    es.addEventListener('done', () => {
      gotDone = true;
      this.backoffMs = 1000;
    });

    es.addEventListener('sync', (ev) => {
      if (handled) return;
      handled = true;
      this.backoffMs = 1000;
      const { commentsAt, mark, ...news } = parsePayload(ev);
      if (this.source === es) this.source = null;
      es.close();
      // A sync that fails leaves the cursor behind, so the server would say there's news again straight away.
      void this.onSync(news)
        .catch(() => false)
        .then((ok) => {
          if (ok && commentsAt !== null && commentsAt > this.lastComments) this.lastComments = commentsAt;
          if (ok && mark !== null && (this.lastMark === null || mark > this.lastMark)) this.lastMark = mark;
          if (!this.running || !this.shouldConnect() || document.visibilityState !== 'visible') return;
          if (ok) {
            this.failedSyncMs = 1000;
            this.scheduleReconnect(150);
          } else {
            this.scheduleReconnect(this.failedSyncMs);
            this.failedSyncMs = Math.min(this.failedSyncMs * 2, 30_000);
          }
        });
    });

    es.onerror = () => {
      if (handled) return;
      if (this.source === es) this.source = null;
      es.close();
      if (!this.running || !this.shouldConnect() || document.visibilityState !== 'visible' || navigator.onLine === false) return;
      // Normal 25s server cycle emits `done` before closing: reconnect promptly; aborted streams back off.
      const delay = gotDone ? 250 : this.backoffMs;
      if (!gotDone) this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
      this.scheduleReconnect(delay);
    };
  }
}
