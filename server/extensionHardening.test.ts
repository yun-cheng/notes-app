import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

function loadExtractors() {
  const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
  const g: Record<string, unknown> = {};
  const fn = new Function('globalThis', src);
  fn(g);
  return g.NotesFeedExtractors as {
    extractDcardApiPost: (
      raw: Record<string, unknown>,
      rawComments?: unknown,
      fallbackForum?: string,
      personaMap?: Map<string, string> | null,
    ) => Record<string, unknown> | null;
    extractPostsForDocument: (doc: unknown, baseUrl: string) => { platform: string | null; items: Array<Record<string, unknown>> };
  };
}

describe('extension hardening regressions (extractors, content, background)', () => {
  it('prevents prototype-chain crash on DCARD_FORUM_LABELS and hardens avatar URL validation', () => {
    const ext = loadExtractors();

    // 1. Forum alias colliding with Object.prototype (`constructor`, `toString`, `__proto__`) never crashes or returns function string.
    const protoPost = ext.extractDcardApiPost({
      id: 260999001,
      forumAlias: 'constructor',
      title: 'Prototype test',
      content: 'Body text',
      avatar: 'https://megapx-assets.dcard.tw/images/abc-123/full.jpeg',
    });
    expect(protoPost).not.toBeNull();
    expect(protoPost?.dcardForum).toBe('constructor');
    expect(protoPost?.dcardForumName).toBeUndefined();
    expect(protoPost?.dcardAuthorAvatar).toBe('https://megapx-assets.dcard.tw/images/abc-123/full.jpeg');

    // 2. Unsafe avatar URLs (userinfo, non-443 port, localhost/private IP, .svgz, .local) are rejected.
    for (const badAvatar of [
      'https://user:pass@megapx-assets.dcard.tw/a.jpg',
      'https://megapx-assets.dcard.tw:8443/a.jpg',
      'https://127.0.0.1/a.jpg',
      'https://10.0.0.5/a.jpg',
      'https://192.168.1.1/a.jpg',
      'https://localhost/a.jpg',
      'https://intranet.local/a.jpg',
      'https://cdn.example.com/pic.svgz?v=1',
      'http://megapx-assets.dcard.tw/a.jpg',
    ]) {
      const p = ext.extractDcardApiPost({
        id: 260999002,
        forumAlias: 'tech_job',
        title: 'Bad Avatar',
        content: 'Body',
        avatar: badAvatar,
      });
      expect(p?.dcardAuthorAvatar, badAvatar).toBeUndefined();
    }
  });

  it('enforces strict chrome.runtime.onMessage sender origin/frame/extension-page checks and fixes dcardConfig ReferenceError', async () => {
    const bgSrc = readFileSync(resolve(process.cwd(), 'extension/background.js'), 'utf8');
    // Verify `fetchDcardSubcommentsBackground` destructures `dcardConfig` (prevents ReferenceError at log call sites).
    const subIdx = bgSrc.indexOf('async function fetchDcardSubcommentsBackground');
    expect(subIdx).toBeGreaterThan(-1);
    const subSlice = bgSrc.slice(subIdx, subIdx + 1200);
    expect(subSlice).toContain('const { stats, dcardConfig } = await getConfig()');
    expect(subSlice).toContain('await discardPendingPhase2TempTab()');

    // Verify manual vs auto dedupeKey separation in both post & comment syncs.
    expect(bgSrc).toContain("${reqVaultId}|${target.postId}|${includeComments ? 'full' : 'post'}|${isManual ? 'manual' : 'auto'}");
    expect(bgSrc).toContain("${reqVaultId}|${target.postId}|${isManual ? 'manual' : 'auto'}");

    // Verify MV3 alarm & onRemoved cleanup for `pendingPhase2TempTab`.
    expect(bgSrc).toContain('DCARD_PHASE2_CLEANUP_ALARM_NAME');
    expect(bgSrc).toContain('armPendingPhase2TempTab(deferredPhase2TabId, target.postId)');

    // Verify age-gate click safety & fast-load race guard in `openShortMediaWithDateInNewTab`.
    expect(bgSrc).toContain("reason: 'age_gate_clicked'");
    expect(bgSrc).toContain('if (!label || negativeRe.test(label) || !positiveRe.test(label)) return false');
    expect(bgSrc).toContain('if (cleaned || id !== tabId || changeInfo.status !== \'complete\' || injecting) return;');
    expect(bgSrc).toContain('if (!cleaned && attempts === 0 && !chrome.runtime?.lastError && live?.status === \'complete\')');

    // Load background.js with a mocked `chrome` runtime to exercise live `onMessage` sender authorization!
    let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean) | null = null;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-test-id',
        getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
        getManifest: () => ({ version: '0.13.0' }),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessageExternal: { addListener: vi.fn() },
        onMessage: {
          addListener: (fn: typeof messageListener) => {
            messageListener = fn;
          },
        },
      },
      tabs: {
        onRemoved: { addListener: vi.fn() },
        query: vi.fn(async () => []),
      },
      alarms: {
        onAlarm: { addListener: vi.fn() },
        clear: vi.fn(async () => true),
        create: vi.fn(async () => undefined),
      },
      contextMenus: { onClicked: { addListener: vi.fn() } },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) },
      },
    };
    try {
      vi.resetModules();
      // @ts-expect-error -- untyped MV3 JS service worker module
      await import('../extension/background.js');
      expect(messageListener).toBeTypeOf('function');

      // 1. Missing or mismatched sender.id is rejected immediately.
      const resp1 = vi.fn();
      expect(messageListener!({ type: 'NOTES_DCARD_SYNC_BOARDS' }, {}, resp1)).toBe(false);
      expect(messageListener!({ type: 'NOTES_DCARD_SYNC_BOARDS' }, { id: 'other-ext' }, resp1)).toBe(false);

      // 2. Content script tab cannot call popup-only admin messages (`NOTES_DCARD_SYNC_BOARDS`, `NOTES_DCARD_UPDATE_ALARM`, `NOTES_SYNC_CUSTOM_BRIDGE_ORIGIN`).
      for (const adminType of ['NOTES_DCARD_SYNC_BOARDS', 'NOTES_DCARD_UPDATE_ALARM', 'NOTES_SYNC_CUSTOM_BRIDGE_ORIGIN']) {
        const resp = vi.fn();
        const ret = messageListener!(
          { type: adminType },
          { id: 'ext-test-id', tab: { id: 1, url: 'https://www.dcard.tw/f' }, url: 'https://www.dcard.tw/f' },
          resp,
        );
        expect(ret).toBe(false);
        expect(resp).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
      }

      // 3. `NOTES_PUSH_ITEMS` rejects subframe senders and cross-platform origin mismatches (e.g. X tab pushing Dcard items).
      const respSubframe = vi.fn();
      expect(
        messageListener!(
          { type: 'NOTES_PUSH_ITEMS', platform: 'dcard', items: [] },
          { id: 'ext-test-id', frameId: 2, tab: { id: 1, url: 'https://www.dcard.tw/f' } },
          respSubframe,
        ),
      ).toBe(false);
      expect(respSubframe).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('top-level') }));

      const respCrossPlatform = vi.fn();
      expect(
        messageListener!(
          { type: 'NOTES_PUSH_ITEMS', platform: 'dcard', items: [] },
          { id: 'ext-test-id', frameId: 0, tab: { id: 1, url: 'https://x.com/home' } },
          respCrossPlatform,
        ),
      ).toBe(false);
      expect(respCrossPlatform).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('origin') }));
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('guards clearPendingSpaModal against visible/navigated tabs and lets manual refetch bypass curPagePost cache in content.js', () => {
    const contentSrc = readFileSync(resolve(process.cwd(), 'extension/content.js'), 'utf8');
    const clearIdx = contentSrc.indexOf('async function clearPendingSpaModal()');
    expect(clearIdx).toBeGreaterThan(-1);
    const clearSlice = contentSrc.slice(clearIdx, clearIdx + 700);
    expect(clearSlice).toContain("document.visibilityState !== 'visible' && cur?.postId === prev.postId");
    expect(contentSrc).toContain('if (!manual && curPagePost?.postId === postId)');
  });
});
