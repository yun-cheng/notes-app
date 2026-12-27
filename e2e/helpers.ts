import { expect, type Page } from '@playwright/test';

export interface ErrorGuard {
  consoleErrors: string[];
  pageErrors: string[];
  httpErrors: string[];
  assertClean: () => void;
}

/**
 * Watches a page for any console errors, uncaught page exceptions, or unexpected HTTP >=400 responses.
 * Pass `allowHttp` to permit specific expected error statuses (e.g., 404 after revoking a public link).
 */
export function watchPageErrors(
  page: Page,
  { allowHttp, allowConsole }: { allowHttp?: (url: string, status: number) => boolean; allowConsole?: (text: string) => boolean } = {},
): ErrorGuard {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error' && !allowConsole?.(msg.text())) consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !allowHttp?.(res.url(), res.status())) {
      httpErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    assertClean() {
      expect(pageErrors, 'uncaught page errors').toEqual([]);
      expect(consoleErrors, 'console.error messages').toEqual([]);
      expect(httpErrors, 'unexpected HTTP >=400 responses').toEqual([]);
    },
  };
}

/**
 * For `test.afterEach` where a test passes requests on with `route.fetch()`: one still on its way as the test ends would
 * otherwise fail whichever test comes next.
 */
export const letGoOfRoutes = ({ page }: { page: Page }) => page.unrouteAll({ behavior: 'ignoreErrors' });

/** Signs the browser into the local demo account (`/demo` or `/demo/sam`) and waits for the app shell to load. */
export async function signInDemo(page: Page, who: 'demo' | 'sam' = 'demo') {
  await page.goto(who === 'sam' ? '/demo/sam' : '/demo');
  await page.waitForURL((u) => !u.pathname.startsWith('/demo'), { timeout: 15_000 });
  await expect(page.locator('.boot')).toHaveCount(0);
}

/** Returns the server's current highest seq for the signed-in demo account via the SSE `hello` watermark. */
export async function latestSeq(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const res = await fetch('/api/sync/events?since=999999999&timeout=50');
    const text = await res.text();
    const match = /data:\s*(\{[^\n]+\})/.exec(text);
    return match ? ((JSON.parse(match[1]) as { seq?: number }).seq ?? 0) : 0;
  });
}

/** Soft-deletes cards created after `since` matching `marker` via API so tests leave the seeded demo clean. */
export async function cleanupDemoCardsContaining(page: Page, marker: string, since = 0) {
  await page.evaluate(
    async ({ needle, after }) => {
      let cursor = after;
      const matches: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[] = [];
      for (let i = 0; i < 100; i++) {
        const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
          records: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[];
          next: number;
          more: boolean;
        };
        for (const r of pull.records) if (!r.deleted && r.payload.includes(needle)) matches.push(r);
        cursor = pull.next;
        if (!pull.more) break;
      }
      if (!matches.length) return;
      const now = Date.now();
      await fetch('/api/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          records: matches.map((r) => ({ ...r, deleted: true, updated_at: Math.max(now, r.updated_at + 1) })),
        }),
      });
    },
    { needle: marker, after: since },
  );
}
