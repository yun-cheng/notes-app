/**
 * Live message delivery client on the web: opens a Server-Sent Events stream (`/api/sync/events`) while the tab is
 * visible and online, triggering an immediate sync whenever another member writes a card or posts a comment.
 */
export class LiveSync {
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private backoffMs = 1000;
  private lastComments = 0;

  constructor(
    private accountId: string,
    private getCursor: () => Promise<number>,
    private onSync: () => Promise<void>,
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
    if (!this.running || document.visibilityState !== 'visible' || navigator.onLine === false) return;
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
    if (!this.running || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect() {
    if (!this.running || this.source || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    let since = 0;
    try {
      since = await this.getCursor();
    } catch {
      this.scheduleReconnect(this.backoffMs);
      return;
    }
    if (!this.running || this.source || document.visibilityState !== 'visible') return;
    const params = new URLSearchParams({ account: this.accountId, since: String(since) });
    if (this.lastComments > 0) params.set('commentsSince', String(this.lastComments));
    const es = new EventSource(`/api/sync/events?${params.toString()}`, { withCredentials: true });
    this.source = es;

    let gotHello = false;
    let handled = false;
    const parsePayload = (ev: Event) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as { comments?: number };
        if (typeof data.comments === 'number' && data.comments > this.lastComments) this.lastComments = data.comments;
      } catch {
        // Ignore malformed event data.
      }
    };

    es.addEventListener('hello', (ev) => {
      gotHello = true;
      this.backoffMs = 1000;
      parsePayload(ev);
    });

    es.addEventListener('sync', (ev) => {
      if (handled) return;
      handled = true;
      this.backoffMs = 1000;
      parsePayload(ev);
      if (this.source === es) this.source = null;
      es.close();
      void this.onSync().finally(() => {
        if (this.running && document.visibilityState === 'visible') this.scheduleReconnect(150);
      });
    });

    es.onerror = () => {
      if (handled) return;
      if (this.source === es) this.source = null;
      es.close();
      if (!this.running || document.visibilityState !== 'visible' || navigator.onLine === false) return;
      // Normal 25s server cycle closes after `hello`: reconnect promptly; network errors back off gently.
      const delay = gotHello ? 250 : this.backoffMs;
      if (!gotHello) this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
      this.scheduleReconnect(delay);
    };
  }
}
