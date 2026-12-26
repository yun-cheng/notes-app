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

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

export class LiveSync {
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private backoffMs = 1000;
  /** How long to wait after a sync the stream started failed: kept apart from `backoffMs`, which a hello resets. */
  private failedSyncMs = 1000;
  private lastComments = 0;
  private lastMark: number | null = null;
  /** The account's read mark (`users.read_mark`) as last heard. */
  private lastReads: number | null = null;

  constructor(
    private accountId: string,
    private getCursor: () => Promise<number>,
    /**
     * Syncs, and says whether it worked: while it doesn't, the stream comes back slower and slower. Given the newest
     * seq the server has for this account, and whether a comment came since the last one this stream saw.
     */
    private onSync: (news: LiveNews) => Promise<boolean>,
    private shouldConnect: () => boolean = () => true,
    /** Something was read, or marked unread, on one of the account's devices, now or since last heard. Says if it was fetched. */
    private onReads: () => Promise<boolean> = async () => true,
  ) {}

  /** Has what changed fetched. If that fails, the next stream's `hello`, seconds later, has it tried again. */
  private async heardReads(reads: unknown) {
    if (typeof reads !== 'number' || reads === this.lastReads) return;
    const before = this.lastReads;
    this.lastReads = reads;
    if (!(await this.onReads().catch(() => false)) && this.lastReads === reads) this.lastReads = before;
  }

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
    if (this.canConnect()) void this.connect();

    return () => {
      this.running = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      this.disconnect();
    };
  }

  private canConnect(): boolean {
    return this.running && this.shouldConnect() && document.visibilityState === 'visible' && !isOffline();
  }

  private resume() {
    if (!this.canConnect()) return;
    this.backoffMs = 1000;
    this.failedSyncMs = 1000;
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
    if (!this.canConnect()) return;
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect() {
    if (this.source || !this.canConnect()) return;
    let since = 0;
    try {
      since = await this.getCursor();
    } catch {
      this.scheduleReconnect(this.backoffMs);
      return;
    }
    if (this.source || !this.canConnect()) return;
    const params = new URLSearchParams({ account: this.accountId, since: String(since) });
    if (this.lastComments > 0) params.set('commentsSince', String(this.lastComments));
    if (this.lastMark !== null) params.set('markSince', String(this.lastMark));
    const es = new EventSource(`/api/sync/events?${params.toString()}`, { withCredentials: true });
    this.source = es;

    let gotDone = false;
    let handled = false;
    let observedComments = this.lastComments;
    let observedMark = this.lastMark;
    /** Parses what the server sent without advancing `lastComments`/`lastMark` until `done` or a successful `onSync`. */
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
      // Buffer baseline watermarks per stream; commit ONLY on `done` or after `onSync` succeeds so a failed sync never poisons `lastMark`.
      if (commentsAt !== null && commentsAt > observedComments) observedComments = commentsAt;
      if (mark !== null && (observedMark === null || mark > observedMark)) observedMark = mark;
    });

    for (const type of ['hello', 'reads']) {
      es.addEventListener(type, (ev) => {
        try {
          void this.heardReads((JSON.parse((ev as MessageEvent<string>).data) as { reads?: unknown }).reads);
        } catch {
          // Fetched with the next sync instead.
        }
      });
    }

    es.addEventListener('done', () => {
      gotDone = true;
      this.backoffMs = 1000;
      if (observedComments > this.lastComments) this.lastComments = observedComments;
      if (observedMark !== null && (this.lastMark === null || observedMark > this.lastMark)) this.lastMark = observedMark;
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
          const nextComments = commentsAt !== null ? Math.max(commentsAt, observedComments) : observedComments;
          const nextMark = mark !== null ? (observedMark !== null ? Math.max(mark, observedMark) : mark) : observedMark;
          if (ok && nextComments > this.lastComments) this.lastComments = nextComments;
          if (ok && nextMark !== null && (this.lastMark === null || nextMark > this.lastMark)) this.lastMark = nextMark;
          if (!this.canConnect()) return;
          if (ok) {
            this.failedSyncMs = 1000;
            this.scheduleReconnect(150);
          } else {
            this.scheduleReconnect(this.failedSyncMs);
            this.failedSyncMs = Math.min(this.failedSyncMs * 2, 120_000);
          }
        });
    });

    es.onerror = () => {
      if (handled) return;
      if (this.source === es) this.source = null;
      es.close();
      if (!this.canConnect()) return;
      // Normal 25s server cycle emits `done` before closing: reconnect promptly; aborted streams back off up to 5m with jitter.
      const delay = gotDone ? 250 : Math.round(this.backoffMs * (0.85 + Math.random() * 0.3));
      if (!gotDone) this.backoffMs = Math.min(this.backoffMs * 2, 300_000);
      this.scheduleReconnect(delay);
    };
  }
}
