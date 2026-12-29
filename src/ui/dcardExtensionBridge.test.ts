import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDcardPostAutoSynced,
  clearDcardVerificationNeeded,
  configureDcardExtension,
  dismissDcardVerificationAlert,
  fetchDcardSubcommentsViaExtension,
  fetchDcardTopicViaExtension,
  getDcardVerificationAlert,
  markDcardPostAutoSynced,
  pingDcardExtension,
  reportDcardVerificationNeeded,
  resetDcardExtensionBridgeState,
  shouldAutoSyncDcardPost,
  syncDcardBoardsViaExtension,
  syncDcardPostViaExtension,
} from './dcardExtensionBridge';

function installFakeTopWindow(origin: string, onPost: (data: Record<string, unknown>, transfer?: unknown[]) => void) {
  const listeners = new Set<(e: MessageEvent) => void>();
  const fakeWin: Record<string, unknown> = {
    location: { origin },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (_t: string, fn: (e: MessageEvent) => void) => void listeners.add(fn),
    removeEventListener: (_t: string, fn: (e: MessageEvent) => void) => void listeners.delete(fn),
    postMessage: (data: Record<string, unknown>, _targetOrigin?: string, transfer?: unknown[]) => {
      onPost(data, transfer);
    },
  };
  fakeWin.top = fakeWin;
  const emit = (data: Record<string, unknown>, eventOrigin = origin, source: unknown = fakeWin) => {
    for (const fn of [...listeners]) {
      fn({ source, origin: eventOrigin, data } as unknown as MessageEvent);
    }
  };
  return { fakeWin, emit };
}

function loadExtensionExtractors() {
  const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
  const sandbox: Record<string, unknown> = { URL, Date, Math, Set, Map, RegExp, Number, String, Array, Object, JSON };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.NotesFeedExtractors as Record<string, (...args: unknown[]) => unknown>;
}

describe('dcardExtensionBridge verification store & post sync cooldown', () => {
  beforeEach(() => {
    resetDcardExtensionBridgeState();
    clearDcardPostAutoSynced('v1:card-1');
  });

  it('tracks verification alerts per vault, sanitizes verify URLs, and supports dismiss + fresh re-trigger', () => {
    reportDcardVerificationNeeded('v1', {
      message: 'Verify Dcard in browser',
      url: 'https://evil.example.com/phish',
    });

    const alert = getDcardVerificationAlert('v1');
    expect(alert).not.toBeNull();
    expect(alert?.url).toBe('https://www.dcard.tw/f');
    expect(alert?.dismissed).toBe(false);
    // Scoped strictly to v1 (not leaking to another vault v2).
    expect(getDcardVerificationAlert('v2')).toBeNull();

    // Valid Dcard post URL is canonicalized and preserved.
    reportDcardVerificationNeeded('v1', {
      url: 'https://www.dcard.tw/f/tech_job/p/256789101?utm_source=x',
    });
    expect(getDcardVerificationAlert('v1')?.url).toBe('https://www.dcard.tw/f/tech_job/p/256789101');

    // Dismiss hides banner, keepDismissed keeps it dismissed on background PING, fresh failure re-opens it.
    dismissDcardVerificationAlert('v1');
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(true);
    reportDcardVerificationNeeded('v1', { keepDismissed: true });
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(true);
    reportDcardVerificationNeeded('v1', { message: 'Fresh failure' });
    expect(getDcardVerificationAlert('v1')?.dismissed).toBe(false);

    clearDcardVerificationNeeded('v1');
    expect(getDcardVerificationAlert('v1')).toBeNull();
  });

  it('clears BOTH vault-scoped and wildcard alerts without short-circuiting and resets state on sign-out', () => {
    reportDcardVerificationNeeded(undefined, { message: 'Global Dcard verify' });
    reportDcardVerificationNeeded('v1', { message: 'Space v1 verify' });
    markDcardPostAutoSynced('v1:card-1', 1000);
    expect(getDcardVerificationAlert('v1')?.message).toBe('Space v1 verify');

    // Clearing v1 must also clear '*' so v1 does not immediately fall back to a stale wildcard banner.
    clearDcardVerificationNeeded('v1');
    expect(getDcardVerificationAlert('v1')).toBeNull();
    expect(getDcardVerificationAlert(undefined)).toBeNull();

    // Full sign-out reset clears alerts and post cooldowns.
    reportDcardVerificationNeeded('v2', { message: 'Space v2 verify' });
    resetDcardExtensionBridgeState();
    expect(getDcardVerificationAlert('v2')).toBeNull();
    expect(shouldAutoSyncDcardPost('v1:card-1', 1500)).toBe(true);
  });

  it('allows clearing post auto-sync cooldown after a verification failure so re-open retries immediately', () => {
    const key = 'v1:card-1';
    expect(shouldAutoSyncDcardPost(key, 1000)).toBe(true);
    markDcardPostAutoSynced(key, 1000);
    expect(shouldAutoSyncDcardPost(key, 2000)).toBe(false);
    clearDcardPostAutoSynced(key);
    expect(shouldAutoSyncDcardPost(key, 2000)).toBe(true);
  });

  it('preserves verification alert when board sync succeeds partially but hot-post prefetch hits needsVerification', async () => {
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    let nextReply: Record<string, unknown> = { ok: true, boardsSynced: 2, imported: 5, needsVerification: true };
    const { fakeWin, emit } = installFakeTopWindow('https://notes.test', (data) => {
      if (data.direction !== 'web-to-ext') return;
      emit({
        channel: 'notes-feed-bridge',
        direction: 'ext-to-web',
        requestId: data.requestId,
        ...nextReply,
      });
    });
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    try {
      const partialRes = await syncDcardBoardsViaExtension({ vaultId: 'v1', boards: ['tech_job'] });
      expect(partialRes.ok).toBe(true);
      expect(partialRes.needsVerification).toBe(true);
      expect(getDcardVerificationAlert('v1')).not.toBeNull();

      nextReply = { ok: true, boardsSynced: 2, imported: 1 };
      const cleanRes = await syncDcardBoardsViaExtension({ vaultId: 'v1', boards: ['tech_job'] });
      expect(cleanRes.ok).toBe(true);
      expect(getDcardVerificationAlert('v1')).toBeNull();
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  });

  it('enforces origin, non-null origin, and top-level window assertions and forwards vaultId on FETCH_DCARD_TOPIC', async () => {
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const seenPayloads: Record<string, unknown>[] = [];
    const { fakeWin, emit } = installFakeTopWindow('https://notes.test', (data) => {
      if (data.direction !== 'web-to-ext') return;
      seenPayloads.push(data);
      // First emit a spoofed cross-origin reply (must be ignored), then valid same-origin reply.
      emit({ channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: data.requestId, ok: false, error: 'spoof' }, 'https://evil.test');
      emit({ channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: data.requestId, ok: true, topic: '台積電', items: [] });
    });
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    try {
      const res = await fetchDcardTopicViaExtension({ topic: '#台積電', limit: 10, vaultId: 'v-paired' });
      expect(res.ok).toBe(true);
      expect((seenPayloads[0]?.payload as Record<string, unknown>)?.vaultId).toBe('v-paired');

      // Iframe context must refuse all bridge traffic.
      fakeWin.top = {};
      expect(await pingDcardExtension(100)).toBeNull();

      // Opaque "null" origin must refuse all bridge traffic.
      fakeWin.top = fakeWin;
      fakeWin.location = { origin: 'null' };
      expect(await pingDcardExtension(100)).toBeNull();
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  });

  it('pairs via externally_connectable or MessageChannel port without broadcasting bearer token on window.postMessage', async () => {
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const secretToken = 'secret-dcard-bearer-token-1234567890';
    const windowBroadcasts: Record<string, unknown>[] = [];
    const directCalls: { extId: string; msg: Record<string, unknown> }[] = [];

    const { fakeWin, emit } = installFakeTopWindow('https://notes-app.yuncheng-dev.workers.dev', (data, transfer) => {
      windowBroadcasts.push(data);
      if (data.action === 'PING') {
        emit({
          channel: 'notes-feed-bridge',
          direction: 'ext-to-web',
          requestId: data.requestId,
          ok: true,
          installed: true,
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          supportsPairingPort: true,
          hasDcardToken: false,
        });
      } else if (data.action === 'PAIR_PORT' && Array.isArray(transfer) && transfer[0]) {
        const port = transfer[0] as MessagePort;
        port.onmessage = (ev) => {
          const pm = ev.data as { action?: string; requestId?: string; payload?: { token?: string; vaultId?: string } };
          expect(pm.action).toBe('CONFIGURE_DCARD');
          expect(pm.payload?.token).toBe(secretToken);
          port.postMessage({
            channel: 'notes-feed-bridge',
            direction: 'ext-to-web',
            requestId: pm.requestId,
            ok: true,
            configured: true,
            dcardVaultId: pm.payload?.vaultId ?? null,
          });
          port.close();
        };
        port.postMessage({ channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: data.requestId, ready: true });
      }
    });

    (globalThis as unknown as { window: unknown }).window = fakeWin;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: (extId: string, msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          directCalls.push({ extId, msg });
          cb({ ok: true, configured: true, dcardVaultId: 'v-direct' });
        },
      },
    };
    try {
      // 1. externally_connectable path: token goes directly to chrome.runtime.sendMessage, never window.postMessage.
      const directRes = await configureDcardExtension({
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        token: secretToken,
        vaultId: 'v-direct',
      });
      expect(directRes.ok).toBe(true);
      expect(directCalls).toHaveLength(1);
      expect(directCalls[0].extId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(JSON.stringify(windowBroadcasts)).not.toContain(secretToken);

      // 2. MessageChannel path (no externally_connectable runtime): token travels only on transferred MessagePort.
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
      windowBroadcasts.length = 0;
      const portRes = await configureDcardExtension({
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        token: secretToken,
        vaultId: 'v-port',
      });
      expect(portRes.ok).toBe(true);
      expect(portRes.dcardVaultId).toBe('v-port');
      expect(windowBroadcasts.some((m) => m.action === 'PAIR_PORT')).toBe(true);
      expect(JSON.stringify(windowBroadcasts)).not.toContain(secretToken);
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window: unknown }).window = prevWindow;
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });
});

type BackgroundModule = {
  TRUSTED_WEB_ORIGINS: Set<string>;
  parseAllowedPushUrl: (raw: string) => URL | null;
  chunkFeedPushItems: (
    items: Record<string, unknown>[],
    opts?: { maxItems?: number; maxBytes?: number },
  ) => Record<string, unknown>[][];
  handleWebBridgeMessage: (
    msg: Record<string, unknown>,
    sender: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  handleExtensionRuntimeMessage: (
    msg: Record<string, unknown>,
    sender: Record<string, unknown>,
    sendResponse: (res: unknown) => void,
  ) => boolean;
};

async function importBackgroundModule(): Promise<BackgroundModule> {
  const modPath = '../../extension/background.js';
  return (await import(/* @vite-ignore */ modPath)) as BackgroundModule;
}

describe('extension background & manifest security / UTF-8 batching hardening', () => {
  it('excludes localhost from production manifest.json content_scripts and TRUSTED_WEB_ORIGINS and enforces HTTPS push URLs', async () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'extension/manifest.json'), 'utf8')) as {
      content_scripts: { matches: string[]; js: string[] }[];
      externally_connectable?: { matches: string[] };
      optional_host_permissions?: string[];
    };
    const bridgeScript = manifest.content_scripts.find((c) => c.js.includes('notes-bridge.js'));
    expect(bridgeScript?.matches).toEqual(['https://notes-app.yuncheng-dev.workers.dev/*']);
    expect(manifest.externally_connectable?.matches).toEqual(['https://notes-app.yuncheng-dev.workers.dev/*']);
    expect(manifest.optional_host_permissions).toContain('http://[::1]/*');

    const bg = await importBackgroundModule();
    expect(bg.TRUSTED_WEB_ORIGINS.has('http://localhost:5191')).toBe(false);
    expect(bg.TRUSTED_WEB_ORIGINS.has('http://127.0.0.1:5191')).toBe(false);
    expect(bg.TRUSTED_WEB_ORIGINS.has('https://notes-app.yuncheng-dev.workers.dev')).toBe(true);

    expect(bg.parseAllowedPushUrl('https://notes.example.com/api/feeds/push')?.protocol).toBe('https:');
    expect(bg.parseAllowedPushUrl('http://localhost:5191/api/feeds/push')?.hostname).toBe('localhost');
    expect(bg.parseAllowedPushUrl('http://127.0.0.1:5191/api/feeds/push')?.hostname).toBe('127.0.0.1');
    expect(bg.parseAllowedPushUrl('http://[::1]:5191/api/feeds/push')?.hostname).toBe('[::1]');
    expect(bg.parseAllowedPushUrl('http://notes.example.com/api/feeds/push')).toBeNull();
    expect(bg.parseAllowedPushUrl('https://user:pass@notes.example.com/api/feeds/push')).toBeNull();
  });

  it('splits POST /api/feeds/push batches by UTF-8 byte budget (<=440 KB) and trims oversized single items', async () => {
    const bg = await importBackgroundModule();
    const encoder = new TextEncoder();
    // 10 CJK items of ~60 KB UTF-8 each (<40 items, but ~600 KB total -> must split into multiple <=440 KB batches).
    const cjkItems = Array.from({ length: 10 }, (_, idx) => ({
      externalId: `dcard:${100000 + idx}`,
      platform: 'dcard',
      text: '台'.repeat(20_000), // 60,000 UTF-8 bytes each
    }));
    const batches = bg.chunkFeedPushItems(cjkItems);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(encoder.encode(JSON.stringify({ items: batch })).length).toBeLessThanOrEqual(440 * 1024);
    }

    // Single item with huge comment list (>500 KB) must be trimmed below 440 KB instead of triggering HTTP 413.
    const hugeComments = Array.from({ length: 1200 }, (_, i) => ({
      floor: i + 1,
      author: '台大',
      content: '推'.repeat(180),
      subComments: [{ subFloor: 1, author: '交大', content: '讚'.repeat(120) }],
    }));
    const trimmedBatches = bg.chunkFeedPushItems([
      { externalId: 'dcard:999999', platform: 'dcard', text: '主文', dcardComments: hugeComments },
    ]);
    expect(trimmedBatches).toHaveLength(1);
    expect(encoder.encode(JSON.stringify({ items: trimmedBatches[0] })).length).toBeLessThanOrEqual(440 * 1024);
  });

  it('enforces paired vaultId on FETCH_DCARD_TOPIC & SYNC_DCARD_POSTS_BATCH and blocks cross-origin CONFIGURE_DCARD overwrite', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      stats: {},
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', getManifest: () => ({ version: '0.8.0' }) },
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
    };
    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal' };

      // FETCH_DCARD_TOPIC requires an active paired vaultId matching dcardConfig.vaultId.
      const missingVault = await bg.handleWebBridgeMessage({ action: 'FETCH_DCARD_TOPIC', payload: { topic: '科技' } }, prodSender);
      expect(missingVault.ok).toBe(false);
      const wrongVault = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_TOPIC', payload: { topic: '科技', vaultId: 'vault-B' } },
        prodSender,
      );
      expect(wrongVault.ok).toBe(false);

      // SYNC_DCARD_POSTS_BATCH validates vaultId immediately before coalescing.
      const wrongBatchVault = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POSTS_BATCH', payload: { vaultId: 'vault-B', posts: [{ postId: '256789101' }] } },
        prodSender,
      );
      expect(wrongBatchVault.ok).toBe(false);

      // CONFIGURE_DCARD, PING, SYNC_DCARD_CONFIG, and FETCH_DCARD_TOPIC from a different configured origin are isolated/redacted.
      store.pushUrl = 'https://selfhosted.example.com/api/feeds/push';
      const otherOriginSender = { frameId: 0, url: 'https://selfhosted.example.com/vaults' };
      const otherPing = await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, otherOriginSender);
      expect(otherPing.ok).toBe(true);
      expect(otherPing.hasDcardToken).toBe(false);
      expect(otherPing.dcardVaultId).toBeNull();
      expect(otherPing.dcardSpaceName).toBeNull();
      expect(otherPing.dcardBoards).toEqual([]);

      const otherConfig = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_CONFIG', payload: { vaultId: 'vault-A', boards: ['gossiping'] } },
        otherOriginSender,
      );
      expect(otherConfig.ok).toBe(false);
      const otherTopic = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_TOPIC', payload: { vaultId: 'vault-A', topic: '科技' } },
        otherOriginSender,
      );
      expect(otherTopic.ok).toBe(false);

      const hijack = await bg.handleWebBridgeMessage(
        {
          action: 'CONFIGURE_DCARD',
          payload: {
            pushUrl: 'https://selfhosted.example.com/api/feeds/push',
            token: 'attacker-token-1234567890',
            vaultId: 'vault-evil',
          },
        },
        otherOriginSender,
      );
      expect(hijack.ok).toBe(false);
      expect(String(hijack.error)).toContain('Reset Dcard pairing');
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('takes posts from a Dcard page that is being left, but not from a frame inside a page', async () => {
    const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const store: Record<string, unknown> = { tokens: { dcard: 'existing-token-1234567890' } };
    vi.stubGlobal('chrome', {
      runtime: { id },
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
      },
    });
    vi.stubGlobal('fetch', async () => new Response('{"updated":1}', { headers: { 'content-type': 'application/json' } }));
    try {
      const bg = await importBackgroundModule();
      const push = (sender: Record<string, unknown>) =>
        new Promise<unknown>((reply) =>
          bg.handleExtensionRuntimeMessage(
            { type: 'NOTES_PUSH_ITEMS', platform: 'dcard', items: [{ externalId: 'dcard:256789778', title: '標題' }] },
            { id, ...sender },
            reply,
          ),
        );
      const url = 'https://www.dcard.tw/f/mood/p/256789778';
      // As Chrome describes them once the tab shows the next site.
      const left = { url, frameId: 5, tab: { url: 'https://example.com/' } };
      expect(await push({ url, frameId: 0, documentLifecycle: 'active', tab: { url } })).toMatchObject({ updated: 1 });
      expect(await push({ ...left, documentLifecycle: 'cached' })).toMatchObject({ updated: 1 });
      expect(await push({ ...left, documentLifecycle: 'pending_deletion' })).toMatchObject({ updated: 1 });

      expect(await push({ ...left, documentLifecycle: 'active' })).toHaveProperty('error');
      expect(await push({ ...left, url: 'https://example.com/', documentLifecycle: 'cached' })).toHaveProperty('error');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('persists hotPrefetchLimit, enforces cooldown without cold deep-link fallback on 403, prefers unfocused SPA-click, and loads subcomments on demand', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
        postsPerBoard: 20,
        autoSyncMinutes: 60,
        hotPrefetchLimit: 10,
      },
      stats: {},
    };
    const sentTabMessages: Array<{ tabId: number; msg: Record<string, unknown> }> = [];
    const createdTabs: Array<Record<string, unknown>> = [];
    const updatedTabs: Array<{ tabId: number; props: Record<string, unknown> }> = [];
    let mockTabReply: (msg: Record<string, unknown>) => Record<string, unknown> = () => ({ ok: false });
    let mockTabs = [
      { id: 10, url: 'https://www.dcard.tw/f/tech_job', status: 'complete', discarded: false, active: true, title: '科技業 - Dcard' },
      { id: 11, url: 'https://www.dcard.tw/f', status: 'complete', discarded: false, active: false, title: 'Dcard' },
    ];

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', getManifest: () => ({ version: '0.9.0' }) },
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
        },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      tabs: {
        query: async () => mockTabs,
        create: async (opts: Record<string, unknown>) => {
          createdTabs.push(opts);
          return { id: 99 };
        },
        update: async (tabId: number, props: Record<string, unknown>) => {
          updatedTabs.push({ tabId, props });
          return { id: tabId };
        },
        remove: async () => undefined,
        sendMessage: (tabId: number, msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          sentTabMessages.push({ tabId, msg });
          cb(mockTabReply(msg));
        },
      },
    };
    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal' };

      // 1. SYNC_DCARD_CONFIG persists hotPrefetchLimit (0 / 10 / 30) and PING returns it.
      const cfgRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_CONFIG', payload: { vaultId: 'vault-A', hotPrefetchLimit: 0 } },
        prodSender,
      );
      expect(cfgRes.ok).toBe(true);
      expect(cfgRes.hotPrefetchLimit).toBe(0);
      const ping1 = await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, prodSender);
      expect(ping1.hotPrefetchLimit).toBe(0);
      expect(ping1.cooldownUntil).toBeNull();

      // 2. FETCH_DCARD_SUBCOMMENTS enforces vaultId, prefers unfocused tab #11, and returns normalized replies.
      const wrongVaultSub = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_SUBCOMMENTS', payload: { vaultId: 'vault-B', postId: '256789101', floor: 1 } },
        prodSender,
      );
      expect(wrongVaultSub.ok).toBe(false);

      mockTabReply = (msg) => {
        if (msg.type === 'NOTES_DCARD_FETCH_SUBCOMMENTS') {
          return {
            ok: true,
            floor: 1,
            commentId: 'cid-b1',
            subComments: [{ subFloor: 1, author: '國立清華大學', content: '同意這點', gender: 'M' }],
          };
        }
        return { ok: false };
      };
      const subRes = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_SUBCOMMENTS', payload: { vaultId: 'vault-A', postId: '256789101', floor: 1, commentId: 'cid-b1' } },
        prodSender,
      );
      expect(subRes.ok).toBe(true);
      expect(subRes.subComments).toHaveLength(1);
      // Preferred unfocused tab 11 (not active tab 10).
      expect(sentTabMessages.at(-1)?.tabId).toBe(11);

      // 3. On 403 blocked reply for SYNC_DCARD_POST:
      //    - Uses allowSpaClick: true on unfocused tab 11
      //    - Records 45-min cooldownUntil, without asking for a verification the person wouldn't find on Dcard
      //    - NEVER opens a new temp tab or calls chrome.tabs.update to cold-navigate the post URL!
      sentTabMessages.length = 0;
      mockTabReply = () => ({ ok: false, blocked: true, error: 'Dcard API returned 403' });
      const blockedRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId: '256789101', forum: 'tech_job' } },
        prodSender,
      );
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.blocked).toBe(true);
      expect(blockedRes.needsVerification).toBeUndefined();
      expect(String(blockedRes.error)).toContain('Dcard refused that request');
      const pingRefused = await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, prodSender);
      expect(pingRefused.needsVerification).toBe(false);
      expect(sentTabMessages[0]?.tabId).toBe(11);
      expect(sentTabMessages[0]?.msg.allowSpaClick).toBe(true);
      expect(createdTabs).toHaveLength(0);
      expect(updatedTabs).toHaveLength(0);

      // 4. While in cooldown, non-manual SYNC_DCARD_POST returns inCooldown immediately without poking any tab,
      //    while explicit manual: true is allowed to retry (and when only active tab 10 exists, allowSpaClick is false).
      sentTabMessages.length = 0;
      const autoSkipped = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId: '256789102', forum: 'tech_job' } },
        prodSender,
      );
      expect(autoSkipped.ok).toBe(false);
      expect(autoSkipped.inCooldown).toBe(true);
      expect(sentTabMessages).toHaveLength(0);

      mockTabs = [mockTabs[0]]; // Only active tab 10 left
      const manualRetry = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId: '256789102', forum: 'tech_job', manual: true } },
        prodSender,
      );
      expect(manualRetry.ok).toBe(false);
      expect(sentTabMessages).toHaveLength(1);
      expect(sentTabMessages[0]?.tabId).toBe(10);
      expect(sentTabMessages[0]?.msg.allowSpaClick).toBe(false);

      const pingAfter = await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, prodSender);
      expect(typeof pingAfter.cooldownUntil).toBe('number');
      expect((pingAfter.cooldownUntil as number) > Date.now()).toBe(true);

      // 5. v0.10.0: On HTTP 429 (`rateLimited: true`), sets `rateLimitedUntil` separately from `needsVerification`,
      //    and `NOTES_DCARD_PAGE_READY` (user browsing Dcard) NEVER erases an active `rateLimitedUntil`!
      mockTabReply = () => ({ ok: false, blocked: true, rateLimited: true, error: 'Dcard rate-limited (429)' });
      const rlRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId: '256789103', forum: 'tech_job', manual: true } },
        prodSender,
      );
      expect(rlRes.ok).toBe(false);
      expect(rlRes.rateLimited).toBe(true);
      expect(rlRes.needsVerification).toBeUndefined();

      const pingRl = await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, prodSender);
      expect(typeof pingRl.rateLimitedUntil).toBe('number');
      expect((pingRl.rateLimitedUntil as number) > Date.now()).toBe(true);
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it("waits for Dcard's own check to pass before asking the person to verify", async () => {
    vi.useFakeTimers();
    const prevFetch = globalThis.fetch;
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      stats: {},
    };
    const runtime: Record<string, unknown> = {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getManifest: () => ({ version: '0.15.6' }),
      lastError: undefined,
    };
    const tab = { id: 77, url: 'https://www.dcard.tw/f/tech_job', status: 'complete', discarded: false, active: false };
    type TabUpdated = (id: number, change: { status: string }, t: typeof tab) => void;
    const onUpdated = new Set<TabUpdated>();
    let passesAfter = 0;
    let nextPageStays = false;
    let navigations = 0;
    let boardReplies: Record<string, unknown>[] = [];
    let asked = 0;
    let fetches = 0;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime,
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      tabs: {
        query: async () => [tab],
        get: async (_id: number, cb?: (t: typeof tab) => void) => {
          cb?.(tab);
          return tab;
        },
        create: async () => ({ ...tab, id: 88 }),
        update: async (id: number, props: { url?: string }) => {
          if (!props.url) return;
          navigations++;
          for (const status of ['loading', 'complete']) for (const fn of [...onUpdated]) fn(id, { status }, tab);
        },
        onUpdated: {
          addListener: (fn: TabUpdated) => void onUpdated.add(fn),
          removeListener: (fn: TabUpdated) => void onUpdated.delete(fn),
        },
        onRemoved: { addListener: () => undefined, removeListener: () => undefined },
        remove: async () => undefined,
        sendMessage: (tabId: number, msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          if (msg.type === 'NOTES_DCARD_FETCH_BOARD') {
            cb(boardReplies.shift());
            return;
          }
          if (tabId === 88) {
            cb(
              msg.type === 'NOTES_DCARD_PAGE_STATE'
                ? { ok: true, state: 'challenge' }
                : { ok: false, needsVerification: true, pageChallenge: true, error: 'Dcard requires browser verification' },
            );
            return;
          }
          if (msg.type === 'NOTES_DCARD_PAGE_STATE') {
            asked++;
            if (asked === 1) {
              // The page is reloading: no one answers.
              runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
              cb(undefined);
              runtime.lastError = undefined;
              return;
            }
            cb({ ok: true, state: asked > passesAfter ? 'ready' : 'challenge' });
            return;
          }
          fetches++;
          cb(
            asked > passesAfter
              ? { ok: false, ...(nextPageStays ? {} : { notFound: true }), error: 'Dcard post was deleted or not found.' }
              : { ok: false, needsVerification: true, pageChallenge: true, error: 'Dcard requires browser verification' },
          );
        },
      },
    };
    try {
      const bg = await importBackgroundModule();
      const sender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal' };
      const sync = async (postId: string) => {
        asked = 0;
        fetches = 0;
        const done = bg.handleWebBridgeMessage(
          { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId, forum: 'tech_job', manual: true } },
          sender,
        );
        await vi.advanceTimersByTimeAsync(30_000);
        return done;
      };
      const needsVerification = async () =>
        (await bg.handleWebBridgeMessage({ action: 'PING', payload: {} }, sender)).needsVerification;

      // Passed by itself after three seconds: the post is asked for again, and nobody is told.
      passesAfter = 3;
      expect((await sync('256789201')).needsVerification).toBeUndefined();
      expect(fetches).toBe(2);
      expect(await needsVerification()).toBe(false);

      // Still there after the wait: now the person is needed.
      passesAfter = 1000;
      expect((await sync('256789202')).needsVerification).toBe(true);
      expect(fetches).toBe(1);
      expect(await needsVerification()).toBe(true);

      // The first page's check took most of the time, so the next page's was cut short: that says nothing about it.
      store.stats = {};
      passesAfter = 8;
      nextPageStays = true;
      const cut = await sync('256789203');
      expect(cut.needsVerification).toBeUndefined();
      expect(String(cut.error)).toContain('Try again in a moment');
      expect(navigations).toBe(0);
      expect(await needsVerification()).toBe(false);

      // Dcard gives one board and refuses the next: what came is saved, and the rest isn't passed off as synced.
      store.stats = {};
      boardReplies = [
        { ok: true, items: [{ externalId: 'dcard:256789204', platform: 'dcard', title: '文', url: 'https://www.dcard.tw/f/tech_job/p/256789204' }] },
        { ok: false, blocked: true, status: 403, error: 'Dcard returned Cloudflare challenge HTML (HTTP 403)' },
      ];
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true, imported: 1 }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
      const boards = bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_BOARDS', payload: { vaultId: 'vault-A', boards: ['tech_job', 'mood'] } },
        sender,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await boards).toMatchObject({ ok: true, imported: 1, blocked: true, error: expect.stringContaining('refused') });
      expect(await needsVerification()).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      vi.useRealTimers();
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('sanitizes subcomments returned by fetchDcardSubcommentsViaExtension', async () => {
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const { fakeWin, emit } = installFakeTopWindow('https://notes.test', (data) => {
      if (data.direction !== 'web-to-ext' || data.action !== 'FETCH_DCARD_SUBCOMMENTS') return;
      emit({
        channel: 'notes-feed-bridge',
        direction: 'ext-to-web',
        requestId: data.requestId,
        ok: true,
        floor: 3,
        commentId: 'cid-3',
        subComments: [
          {
            subFloor: 1,
            author: '國立成功大學',
            content: '第一則子留言\n第二行',
            gender: 'F',
            avatar: 'javascript:alert(1)',
          },
          { subFloor: 2, author: '[object Object]', content: '有效內容', gender: 'M' },
        ],
      });
    });
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    try {
      const res = await fetchDcardSubcommentsViaExtension({
        vaultId: 'v1',
        url: 'https://www.dcard.tw/f/tech_job/p/256789101',
        floor: 3,
        commentId: 'cid-3',
      });
      expect(res.ok).toBe(true);
      expect(res.subComments).toEqual([
        { subFloor: 1, author: '國立成功大學', content: '第一則子留言\n第二行', gender: 'F' },
        { subFloor: 2, author: '匿名', content: '有效內容', gender: 'M' },
      ]);
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window: unknown }).window = prevWindow;
    }
  });
});

describe('extension/extractors.js Cloudflare & lurl.cc/myppt.cc hardening', () => {
  it('detects expanded Cloudflare block pages (.cf-error-details, Access denied, Sorry you have been blocked)', () => {
    const ext = loadExtensionExtractors();
    const makeDoc = (opts: { title?: string; bodyText?: string; selectors?: string[] }) => ({
      title: opts.title ?? '',
      body: { textContent: opts.bodyText ?? '' },
      getElementById: () => null,
      querySelector: (sel: string) =>
        (opts.selectors ?? []).some((s) => sel.includes(s)) ? {} : null,
    });

    expect(ext.isCloudflareChallengeDocument(makeDoc({ selectors: ['.cf-error-details'] }))).toBe(true);
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({ title: 'Access denied | www.dcard.tw used Cloudflare', bodyText: 'Error 1020 Access denied Ray ID: abc' }),
      ),
    ).toBe(true);
    expect(
      ext.isCloudflareChallengeDocument(makeDoc({ bodyText: 'Sorry, you have been blocked. You are unable to access dcard.tw' })),
    ).toBe(true);
    // Real hydrated Dcard page is NOT flagged as challenge.
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({ title: '分享 - Dcard', selectors: ['script#__NEXT_DATA__'], bodyText: 'Access denied in post body' }),
      ),
    ).toBe(false);
  });

  it('preserves lurl.cc/myppt.cc links in API comments, subcomments, and >8000-char posts without substring false matches', () => {
    const ext = loadExtensionExtractors();
    // Exact URL boundary check prevents substring collision (`Demo1` vs `Demo12`).
    expect(ext.textContainsUrl('看圖 https://lurl.cc/Demo12 這裡', 'https://lurl.cc/Demo1')).toBe(false);
    expect(ext.textContainsUrl('看圖 https://lurl.cc/Demo12 這裡', 'https://lurl.cc/Demo12')).toBe(true);

    // API comment & subComment preserve external links from `links` and `mediaMeta`.
    const comment = ext.extractDcardApiComment({
      floor: 1,
      content: '附圖 https://lurl.cc/Demo12',
      links: ['https://lurl.cc/Demo1'],
      mediaMeta: [{ type: 'link', url: 'https://myppt.cc/AbC99' }],
      __subComments: [
        {
          subFloor: 1,
          content: '補充連結',
          links: ['https://lurl.cc/SubLink1'],
        },
      ],
    }) as { content: string; subComments?: { content: string }[] };
    expect(comment.content).toContain('https://lurl.cc/Demo12');
    expect(comment.content).toContain('https://lurl.cc/Demo1');
    expect(comment.content).toContain('https://myppt.cc/AbC99');
    expect(comment.subComments?.[0]?.content).toContain('https://lurl.cc/SubLink1');

    // Long >8000-char API post reserves tail budget AND preserves a link sitting right near the truncation boundary.
    const boundaryText = `${'a'.repeat(7975)} https://lurl.cc/Boundary1`;
    const mergedBoundary = ext.appendExternalLinksPreservingBudget(
      boundaryText,
      ['https://myppt.cc/Appended2'],
      8000,
    ) as string;
    expect(mergedBoundary.length).toBeLessThanOrEqual(8000);
    expect(mergedBoundary).toContain('https://lurl.cc/Boundary1');
    expect(mergedBoundary).toContain('https://myppt.cc/Appended2');

    const longPost = ext.extractDcardApiPost({
      id: 256789999,
      forumAlias: 'tech_job',
      title: '超長心得',
      content: '這是一篇很長的心得文章。'.repeat(900), // >10,000 chars
      links: ['https://lurl.cc/LongTail1', 'https://myppt.cc/LongTail2'],
    }) as { text: string };
    expect(longPost.text.length).toBeLessThanOrEqual(8000);
    expect(longPost.text).toContain('https://lurl.cc/LongTail1');
    expect(longPost.text).toContain('https://myppt.cc/LongTail2');
  });

  it('v0.10.0: preserves active rate_limit alert across passive res.ok and does not suppress new rate_limit after dismissed verify', () => {
    resetDcardExtensionBridgeState();
    const future = Date.now() + 30 * 60_000;
    reportDcardVerificationNeeded('v-rl', { kind: 'verify', message: 'Verify please' });
    dismissDcardVerificationAlert('v-rl');
    expect(getDcardVerificationAlert('v-rl')?.dismissed).toBe(true);

    // A new rate_limit alert with keepDismissed=true must NOT inherit dismissed=true from a different alert kind!
    reportDcardVerificationNeeded('v-rl', { kind: 'rate_limit', until: future, keepDismissed: true });
    const rlAlert = getDcardVerificationAlert('v-rl');
    expect(rlAlert?.kind).toBe('rate_limit');
    expect(rlAlert?.dismissed).toBe(false);
    expect(rlAlert?.until).toBe(future);

    // Passive res.ok calling clearDcardVerificationNeeded() without clearRateLimit must preserve the active rate_limit alert.
    clearDcardVerificationNeeded('v-rl');
    expect(getDcardVerificationAlert('v-rl')?.kind).toBe('rate_limit');

    // Explicit clearRateLimit: true (from PING once cooldown expired) clears it cleanly.
    clearDcardVerificationNeeded('v-rl', { clearRateLimit: true });
    expect(getDcardVerificationAlert('v-rl')).toBeNull();
  });

  it('v0.10.0: dcard-passive-hook.js blocks reused-XHR private leaks, detects 429, and replays buffered startup events', () => {
    const code = readFileSync(resolve(process.cwd(), 'extension/dcard-passive-hook.js'), 'utf8');
    const posted: unknown[] = [];
    const msgListeners: Array<(ev: { source: unknown; origin: string; data: unknown }) => void> = [];

    class FakeXHR {
      status = 200;
      responseType = '';
      responseText = '';
      response: unknown = null;
      private headers: Record<string, string> = { 'content-type': 'application/json' };
      private listeners: Array<() => void> = [];
      open(_m: string, _u: string) {}
      send() {}
      addEventListener(type: string, fn: () => void) {
        if (type === 'load') this.listeners.push(fn);
      }
      getResponseHeader(name: string) {
        return this.headers[name.toLowerCase()] ?? null;
      }
      triggerLoad(status: number, body: unknown) {
        this.status = status;
        this.responseText = JSON.stringify(body);
        for (const fn of this.listeners) fn();
      }
    }

    const fakeWindow: Record<string, unknown> = {
      location: { origin: 'https://www.dcard.tw' },
      postMessage: (msg: unknown) => posted.push(msg),
      addEventListener: (type: string, fn: (ev: { source: unknown; origin: string; data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      fetch: async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
      XMLHttpRequest: FakeXHR,
    };
    const sandbox = {
      globalThis: fakeWindow,
      window: fakeWindow,
      location: fakeWindow.location,
      URL,
      setTimeout,
      clearTimeout,
    };
    vm.runInNewContext(code, sandbox);

    // 1. Reused XHR: public board request followed by private /service/api/v2/me request MUST NOT leak /me!
    const xhr = new FakeXHR();
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?popular=true');
    xhr.send();
    xhr.triggerLoad(200, [{ id: 256789001, title: 'Public post' }]);

    xhr.open('GET', '/service/api/v2/me');
    xhr.send();
    xhr.triggerLoad(200, { email: 'private@user.test', token: 'secret' });

    // 2. Paginated request marks paginated=true; 429 emits rate_limit.
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?popular=false&before=256789001');
    xhr.send();
    xhr.triggerLoad(429, { error: 'rate limit' });

    const beforeReadyCount = posted.length;
    expect(beforeReadyCount).toBe(2);
    expect(posted[0]).toMatchObject({
      channel: 'notes-dcard-passive',
      kind: 'board',
      forum: 'tech_job',
      popular: true,
      paginated: false,
    });
    expect(posted[1]).toMatchObject({
      channel: 'notes-dcard-passive',
      kind: 'rate_limit',
      status: 429,
    });
    expect(JSON.stringify(posted)).not.toContain('private@user.test');

    // 3. Once content.js signals ready, pre-ready buffered messages replay cleanly.
    for (const fn of msgListeners) {
      fn({ source: fakeWindow, origin: 'https://www.dcard.tw', data: { channel: 'notes-dcard-passive-ready' } });
    }
    expect(posted.length).toBe(4);
    expect(posted[2]).toMatchObject({ kind: 'board', forum: 'tech_job' });
    expect(posted[3]).toMatchObject({ kind: 'rate_limit', status: 429 });

    // 4. Hardening: pinned/ids/small-limit board responses mark paginated=true, oversized chunked json XHR is dropped,
    //    and hook guard is non-enumerable (no globalThis.__notesDcardPassiveHooked fingerprint).
    expect(Object.keys(fakeWindow)).not.toContain('__notesDcardPassiveHooked');
    posted.length = 0;
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?popular=true&pinned=true');
    xhr.send();
    xhr.triggerLoad(200, [{ id: 1, title: 'Pinned' }]);
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?popular=true&limit=3');
    xhr.send();
    xhr.triggerLoad(200, [{ id: 2, title: 'Mini widget' }]);
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?ids=1,2');
    xhr.send();
    xhr.triggerLoad(200, [{ id: 3, title: 'By IDs' }]);
    expect(posted).toHaveLength(3);
    for (const item of posted) {
      expect(item).toMatchObject({ kind: 'board', paginated: true });
    }

    posted.length = 0;
    xhr.responseType = 'json';
    xhr.response = Array.from({ length: 201 }, (_, i) => ({ id: i }));
    xhr.open('GET', '/service/api/v2/forums/tech_job/posts?popular=true');
    xhr.send();
    xhr.triggerLoad(200, []);
    expect(posted).toHaveLength(0);
  });

  it('v0.10.0 hardening: never downgrades active rate_limit to verify, preserves partial post needsVerification, and blocks manual SYNC_DCARD_BOARDS during 429', async () => {
    resetDcardExtensionBridgeState();
    const future = Date.now() + 30 * 60_000;
    reportDcardVerificationNeeded('v-keep', { kind: 'rate_limit', until: future });
    // Incoming Cloudflare verify ping must NOT downgrade or clobber an active rate_limit banner (vault-scoped OR wildcard `*`).
    reportDcardVerificationNeeded('v-keep', { kind: 'verify' });
    expect(getDcardVerificationAlert('v-keep')).toMatchObject({ kind: 'rate_limit', until: future });
    reportDcardVerificationNeeded(undefined, { kind: 'rate_limit', until: future });
    reportDcardVerificationNeeded('v-wild', { kind: 'verify' });
    expect(getDcardVerificationAlert('v-wild')).toMatchObject({ kind: 'rate_limit', until: future });
    clearDcardVerificationNeeded(undefined, { clearRateLimit: true });

    // Partial post sync (`ok: true` + `needsVerification: true`) must raise verification alert instead of clearing it.
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const { fakeWin, emit } = installFakeTopWindow('https://notes.test', (data) => {
      if (data.direction !== 'web-to-ext') return;
      emit({
        channel: 'notes-feed-bridge',
        direction: 'ext-to-web',
        requestId: data.requestId,
        ok: true,
        throttled: true,
        needsVerification: true,
      });
    });
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    try {
      const postRes = await syncDcardPostViaExtension({
        vaultId: 'v-partial',
        url: 'https://www.dcard.tw/f/tech_job/p/256789101',
      });
      expect(postRes.ok).toBe(true);
      expect(getDcardVerificationAlert('v-partial')?.kind).toBe('verify');
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window: unknown }).window = prevWindow;
    }

    // Background SYNC_DCARD_BOARDS must unconditionally respect active 429 rateLimitedUntil even with manual: true,
    // and tryInjectDcardContentScript must inject MAIN-world dcard-passive-hook.js alongside extractors.js/content.js.
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const injectedScripts: Array<{ files: string[]; world?: string }> = [];
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      stats: { dcard: { rateLimitedUntil: Date.now() + 20 * 60_000 } },
    };
    let sendCalls = 0;
    const runtimeMock: Record<string, unknown> = {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getManifest: () => ({ version: '0.10.0' }),
      lastError: undefined,
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: runtimeMock,
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      scripting: {
        executeScript: async (spec: { files: string[]; world?: string }) => {
          injectedScripts.push(spec);
          return [];
        },
      },
      tabs: {
        get: async (tabId: number) => ({ id: tabId, url: 'https://www.dcard.tw/f/tech_job' }),
        query: async () => [
          { id: 22, url: 'https://www.dcard.tw/f/tech_job', status: 'complete', discarded: false, active: false, title: '科技業 - Dcard' },
        ],
        sendMessage: (_tabId: number, _msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          sendCalls++;
          if (sendCalls === 1) {
            runtimeMock.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
            cb(undefined);
            runtimeMock.lastError = undefined;
            return;
          }
          cb({ ok: true, floor: 1, subComments: [] });
        },
      },
    };
    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal' };
      const blockedBoard = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_BOARDS', payload: { vaultId: 'vault-A', boards: ['tech_job'], manual: true } },
        prodSender,
      );
      expect(blockedBoard.ok).toBe(false);
      expect(blockedBoard.rateLimited).toBe(true);
      expect(sendCalls).toBe(0);

      // Clear rate limit and trigger content-script injection recovery -> verify MAIN-world passive hook is injected first.
      store.stats = {};
      const subRes = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_SUBCOMMENTS', payload: { vaultId: 'vault-A', postId: '256789101', floor: 1 } },
        prodSender,
      );
      expect(subRes.ok).toBe(true);
      expect(injectedScripts).toEqual([
        expect.objectContaining({ files: ['dcard-passive-hook.js'], world: 'MAIN' }),
        expect.objectContaining({ files: ['extractors.js', 'content.js'] }),
      ]);
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('reads/clears vault-scoped Dcard fetch logs and strictly allowlists OPEN_SHORT_MEDIA_WITH_DATE targets', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      dcardFetchLog: [
        { id: 'log-1', at: 2000, vaultId: 'vault-A', kind: 'board', target: 'tech_job', source: 'passive', status: 'ok', count: 5 },
        { id: 'log-2', at: 1500, vaultId: 'vault-B', kind: 'post', target: 'Other space', source: 'api', status: 'ok' },
      ],
    };
    const createdTabs: Array<Record<string, unknown>> = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', getManifest: () => ({ version: '0.11.0' }) },
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
        },
      },
      tabs: {
        create: async (opts: Record<string, unknown>) => {
          createdTabs.push(opts);
          return { id: 99, url: opts.url };
        },
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onRemoved: { addListener: () => undefined, removeListener: () => undefined },
      },
      scripting: {
        executeScript: async () => [],
      },
    };
    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/vault/vault-A/feeds' };

      // Fetch log respects vaultId isolation.
      const wrongVaultLogs = await bg.handleWebBridgeMessage(
        { action: 'GET_DCARD_FETCH_LOG', payload: { vaultId: 'vault-B' } },
        prodSender,
      );
      expect(wrongVaultLogs.ok).toBe(false);

      const logsRes = await bg.handleWebBridgeMessage(
        { action: 'GET_DCARD_FETCH_LOG', payload: { vaultId: 'vault-A' } },
        prodSender,
      );
      expect(logsRes.ok).toBe(true);
      const fetchedLogs = logsRes.logs as Array<{ target: string }>;
      expect(fetchedLogs).toHaveLength(1);
      expect(fetchedLogs[0].target).toBe('tech_job');

      const clearRes = await bg.handleWebBridgeMessage(
        { action: 'CLEAR_DCARD_FETCH_LOG', payload: { vaultId: 'vault-A' } },
        prodSender,
      );
      expect(clearRes.ok).toBe(true);
      expect((store.dcardFetchLog as Array<{ id: string }>).map((e) => e.id)).toEqual(['log-2']);

      // OPEN_SHORT_MEDIA_WITH_DATE strictly allowlists https://myppt.cc/<code> and https://lurl.cc/<code>.
      const badHost = await bg.handleWebBridgeMessage(
        { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: 'https://evil.example/Abc123', passwords: ['1221'] } },
        prodSender,
      );
      expect(badHost.ok).toBe(false);
      expect(createdTabs).toHaveLength(0);

      const badProto = await bg.handleWebBridgeMessage(
        { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: 'http://myppt.cc/Abc123', passwords: ['1221'] } },
        prodSender,
      );
      expect(badProto.ok).toBe(false);

      const okOpen = await bg.handleWebBridgeMessage(
        { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: 'https://www.myppt.cc/Vid001', passwords: ['1221', '1220'] } },
        prodSender,
      );
      expect(okOpen.ok).toBe(true);
      expect(okOpen.opened).toBe(true);
      expect(createdTabs).toEqual([{ url: 'https://myppt.cc/Vid001', active: true }]);

      // drrop.cc/v/... and oktw.cc/... are allowed, while delete/manage/query-delete URLs are strictly refused.
      for (const badUrl of [
        'https://drrop.cc/d/SecretDelete123',
        'https://drrop.cc//d/SecretDelete123',
        'https://drrop.cc/d%2fSecretDelete123',
        'https://drrop.cc/v/AbCd123?delete=1',
        'https://oktw.cc/manage/Secret1',
        'https://oktw.cc/OkDemo1?action=delete',
      ]) {
        const res = await bg.handleWebBridgeMessage(
          { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: badUrl, passwords: ['1224'] } },
          prodSender,
        );
        expect(res.ok).toBe(false);
      }

      const drropOpen = await bg.handleWebBridgeMessage(
        { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: 'https://www.drrop.cc/v/DrDemo1', passwords: ['1224'] } },
        prodSender,
      );
      expect(drropOpen.ok).toBe(true);
      const oktwOpen = await bg.handleWebBridgeMessage(
        { action: 'OPEN_SHORT_MEDIA_WITH_DATE', payload: { url: 'https://www.oktw.cc/OkDemo1', passwords: ['1224'] } },
        prodSender,
      );
      expect(oktwOpen.ok).toBe(true);
      expect(createdTabs).toEqual([
        { url: 'https://myppt.cc/Vid001', active: true },
        { url: 'https://drrop.cc/v/DrDemo1', active: true },
        { url: 'https://oktw.cc/OkDemo1', active: true },
      ]);
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('splits SYNC_DCARD_POST (includeComments: false) and SYNC_DCARD_POST_COMMENTS into separate post and comments fetch-log stages', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const prevFetch = globalThis.fetch;
    const pushedBodies: Array<Record<string, unknown>> = [];
    const tabMessages: Array<Record<string, unknown>> = [];
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      stats: { dcard: {} },
      dcardFetchLog: [],
    };
    const runtimeMock: Record<string, unknown> = {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getManifest: () => ({ version: '0.12.0' }),
      lastError: undefined,
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: runtimeMock,
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      tabs: {
        query: async () => [
          { id: 44, url: 'https://www.dcard.tw/f/tech_job', status: 'complete', discarded: false, active: false },
        ],
        sendMessage: (_tabId: number, msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          tabMessages.push(msg);
          if (msg.type === 'NOTES_DCARD_FETCH_POST') {
            cb({
              ok: true,
              source: 'api',
              commentsIncluded: false,
              expectedComments: 12,
              item: {
                externalId: 'dcard:256789555',
                platform: 'dcard',
                title: 'Two Phase Post',
                text: 'Full article body loaded first!',
                url: 'https://www.dcard.tw/f/tech_job/p/256789555',
                dcardForum: 'tech_job',
                dcardCommentCount: 12,
              },
            });
            return;
          }
          if (msg.type === 'NOTES_DCARD_FETCH_POST_COMMENTS') {
            cb({
              ok: true,
              source: 'api',
              item: {
                externalId: 'dcard:256789555',
                platform: 'dcard',
                commentsOnly: true,
                title: 'Two Phase Post',
                url: 'https://www.dcard.tw/f/tech_job/p/256789555',
                dcardForum: 'tech_job',
                dcardComments: [{ floor: 1, author: '國立臺灣大學', content: 'First comment!' }],
                dcardCommentCount: 12,
                dcardDetailSyncedAt: Date.now(),
              },
            });
            return;
          }
          cb({ ok: false, error: 'Unexpected message' });
        },
      },
    };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.body) pushedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ imported: 0, updated: 1, skipped: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal?vault=vault-A' };

      // Phase 1: Main post ONLY (`includeComments: false`).
      const p1 = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST',
          payload: {
            vaultId: 'vault-A',
            url: 'https://www.dcard.tw/f/tech_job/p/256789555',
            includeComments: false,
          },
        },
        prodSender,
      );
      expect(p1.ok).toBe(true);
      expect(p1.commentsIncluded).toBe(false);
      expect(p1.expectedComments).toBe(12);
      expect(tabMessages[0]).toMatchObject({ type: 'NOTES_DCARD_FETCH_POST', includeComments: false });

      // Phase 2: Comments ONLY (`SYNC_DCARD_POST_COMMENTS`), enforcing vaultId.
      const wrongVault = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST_COMMENTS',
          payload: { vaultId: 'vault-B', url: 'https://www.dcard.tw/f/tech_job/p/256789555' },
        },
        prodSender,
      );
      expect(wrongVault.ok).toBe(false);

      const p2 = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST_COMMENTS',
          payload: {
            vaultId: 'vault-A',
            url: 'https://www.dcard.tw/f/tech_job/p/256789555',
            title: 'Two Phase Post',
          },
        },
        prodSender,
      );
      expect(p2.ok).toBe(true);
      expect(p2.commentCount).toBe(1);
      expect(tabMessages[1]).toMatchObject({ type: 'NOTES_DCARD_FETCH_POST_COMMENTS', postId: '256789555' });

      // Wait a microtask for fire-and-forget log persistence.
      await new Promise((r) => setTimeout(r, 20));
      const logs = (store.dcardFetchLog as Array<{ kind: string; target: string; message?: string }>) ?? [];
      expect(logs.map((l) => l.kind)).toEqual(['comments', 'post']);
      expect(logs[0].message).toBe('1 comment');
      expect(logs[1].message).toBeUndefined();
      expect((pushedBodies[1]?.items as Array<{ commentsOnly?: boolean }>)[0]?.commentsOnly).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('never lets a vault-scoped verify alert shadow an active global 429 rate_limit alert in either order', () => {
    resetDcardExtensionBridgeState();
    const futureUntil = Date.now() + 10 * 60_000;

    // Order 1: vault verify arrives first, then global (*) 429 arrives -> global 429 wins for that vault!
    reportDcardVerificationNeeded('v1', { kind: 'verify', message: 'Verify v1' });
    expect(getDcardVerificationAlert('v1')?.kind).toBe('verify');
    reportDcardVerificationNeeded(undefined, { kind: 'rate_limit', until: futureUntil });
    expect(getDcardVerificationAlert('v1')?.kind).toBe('rate_limit');

    // Order 2: another vault verify arrives while global (*) 429 is active -> ignored, global 429 stays active!
    reportDcardVerificationNeeded('v1', { kind: 'verify', message: 'Stale verify' });
    expect(getDcardVerificationAlert('v1')?.kind).toBe('rate_limit');
    resetDcardExtensionBridgeState();
  });

  it('watches allowlisted short-media tabs from any app for date-password unlock and blocks/closes ad popups', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const store: Record<string, unknown> = {
      stats: {},
    };
    const executed: Array<{ tabId: number; files?: string[]; args?: unknown[] }> = [];
    const removedTabs: number[] = [];
    const updatedTabs: Array<{ tabId: number; props: Record<string, unknown> }> = [];
    const registeredScripts: Array<Record<string, unknown>> = [];
    const unregisteredIds: string[] = [];
    const tabsById = new Map<number, { id: number; url: string; status: string }>([
      [101, { id: 101, url: 'https://drrop.cc/v/DrWatch1', status: 'complete' }],
      [102, { id: 102, url: 'https://drrop.cc/d/SecretDelete1', status: 'complete' }],
      [103, { id: 103, url: 'https://oktw.cc/OkWatch1', status: 'complete' }],
    ]);

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext-test-id', getManifest: () => ({ version: '0.15.0' }) },
      storage: {
        local: {
          get: async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
      },
      tabs: {
        get: async (id: number) => {
          const t = tabsById.get(id);
          if (!t) throw new Error('no tab');
          return t;
        },
        remove: async (id: number) => {
          removedTabs.push(id);
        },
        update: async (tabId: number, props: Record<string, unknown>) => {
          updatedTabs.push({ tabId, props });
          return { id: tabId };
        },
      },
      scripting: {
        executeScript: async (spec: { target: { tabId: number }; files?: string[]; args?: unknown[] }) => {
          executed.push({ tabId: spec.target.tabId, files: spec.files, args: spec.args });
          return [{ result: { done: false, tried: '1224' } }];
        },
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          registeredScripts.push(...scripts);
        },
        unregisterContentScripts: async (opts: { ids: string[] }) => {
          unregisteredIds.push(...opts.ids);
        },
      },
    };

    try {
      // @ts-expect-error extension/background.js is plain ESM JS without .d.ts
      const bg = await import('../../extension/background.js');

      // 1. Taipei UTC+8 date candidates handle UTC midnight cleanly (2026-12-23T18:00Z -> Dec 24 Taipei -> ['1224', '1223']).
      expect(bg.buildTaipeiDateCandidates(Date.UTC(2026, 11, 23, 18, 0, 0))).toEqual(['1224', '1223']);

      // 2. Directly opening drrop.cc/v/... from ANY app triggers popup guard + date-password auto-unlock.
      const watchRes = await bg.handleShortMediaTabUpdated(
        101,
        { status: 'complete' },
        { id: 101, url: 'https://drrop.cc/v/DrWatch1', status: 'complete' },
      );
      expect(watchRes.action).toBe('auto_unlock');
      expect(executed.some((e) => e.tabId === 101 && e.files?.includes('short-media-popup-guard.js'))).toBe(true);
      expect(executed.some((e) => e.tabId === 101 && Array.isArray(e.args) && e.args[0] === 'DrWatch1')).toBe(true);

      // 3. Destructive delete URL (drrop.cc/d/...) is NEVER auto-unlocked.
      executed.length = 0;
      const delRes = await bg.handleShortMediaTabUpdated(
        102,
        { status: 'complete' },
        { id: 102, url: 'https://drrop.cc/d/SecretDelete1', status: 'complete' },
      );
      expect(delRes.action).toBe('not_share_url');
      expect(executed.filter((e) => Array.isArray(e.args))).toHaveLength(0);

      // 4. Respects shortMediaAutoUnlock: false toggle.
      store.shortMediaAutoUnlock = false;
      const pausedRes = await bg.handleShortMediaTabUpdated(
        103,
        { status: 'complete' },
        { id: 103, url: 'https://oktw.cc/OkWatch1', status: 'complete' },
      );
      expect(pausedRes.action).toBe('unlock_disabled');
      store.shortMediaAutoUnlock = true;

      // 5. Ad popup spawned from short-media opener tab (immediate URL) is closed & opener refocused.
      tabsById.set(201, { id: 201, url: 'https://popads-promo.example/click?aff=1', status: 'loading' });
      const closedImmediate = await bg.handleShortMediaTabCreated({
        id: 201,
        openerTabId: 101,
        pendingUrl: 'https://popads-promo.example/click?aff=1',
      });
      expect(closedImmediate).toBe(true);
      expect(removedTabs).toEqual([201]);
      expect(updatedTabs).toEqual([{ tabId: 101, props: { active: true } }]);
      expect((store.stats as { shortMediaPopupsBlocked?: number }).shortMediaPopupsBlocked).toBe(1);

      // 6. Deferred popunder (opens about:blank first, then navigates to ad URL in onUpdated) is also closed.
      tabsById.set(202, { id: 202, url: 'about:blank', status: 'loading' });
      const createdBlank = await bg.handleShortMediaTabCreated({
        id: 202,
        openerTabId: 101,
        pendingUrl: 'about:blank',
      });
      expect(createdBlank).toBe(false);
      expect(removedTabs).toEqual([201]);
      const updatedToAd = await bg.handleShortMediaTabUpdated(
        202,
        { url: 'https://gambling-ad.example/landing' },
        { id: 202, url: 'https://gambling-ad.example/landing' },
      );
      expect(updatedToAd.action).toBe('closed_ad_popup');
      expect(removedTabs).toEqual([201, 202]);
      expect((store.stats as { shortMediaPopupsBlocked?: number }).shortMediaPopupsBlocked).toBe(2);

      // 7. Legitimate child tabs (same-family CDN, direct HTTPS media, Dcard, chrome://newtab, no opener) are NOT closed,
      //    while http downgrades, destructive short-media URLs, blob:/about:blank#1, and spoofed suffixes are rejected.
      expect(bg.isAllowedShortMediaChildUrl('https://cdn.drrop.cc/uploads/pic.jpg', 'drrop.cc')).toBe(true);
      expect(bg.isAllowedShortMediaChildUrl('https://media.r2.dev/clip.mp4', 'myppt.cc')).toBe(true);
      expect(bg.isAllowedShortMediaChildUrl('https://www.dcard.tw/f/talk/p/123456', 'lurl.cc')).toBe(true);
      expect(bg.isAllowedShortMediaChildUrl('chrome://newtab/', 'lurl.cc')).toBe(true);
      expect(bg.isAllowedShortMediaChildUrl('https://evil-ad.example/pop', 'lurl.cc')).toBe(false);
      expect(bg.isAllowedShortMediaChildUrl('https://evildcard.tw/pop', 'lurl.cc')).toBe(false);
      expect(bg.isAllowedShortMediaChildUrl('http://lurl.cc/Abc123', 'lurl.cc')).toBe(false);
      expect(bg.isAllowedShortMediaChildUrl('https://drrop.cc/d/SecretDelete', 'drrop.cc')).toBe(false);
      expect(bg.isAllowedShortMediaChildUrl('about:blank#1', 'lurl.cc')).toBe(false);
      expect(bg.isAllowedShortMediaChildUrl('blob:https://lurl.cc/1234', 'lurl.cc')).toBe(false);

      // 7b. blob: and about:blank#1 trampolines remain tracked and are closed once they navigate to an ad URL.
      tabsById.set(205, { id: 205, url: 'blob:https://drrop.cc/uuid-1', status: 'loading' });
      expect(
        await bg.handleShortMediaTabCreated({ id: 205, openerTabId: 101, pendingUrl: 'blob:https://drrop.cc/uuid-1' }),
      ).toBe(false);
      expect(
        (
          await bg.handleShortMediaTabUpdated(
            205,
            { url: 'https://trampoline-ad.example/offer' },
            { id: 205, url: 'https://trampoline-ad.example/offer' },
          )
        ).action,
      ).toBe('closed_ad_popup');
      expect(removedTabs).toContain(205);

      tabsById.set(206, { id: 206, url: 'about:blank#tricky', status: 'loading' });
      expect(await bg.handleShortMediaTabCreated({ id: 206, openerTabId: 101, pendingUrl: 'about:blank#tricky' })).toBe(
        false,
      );
      expect(
        (
          await bg.handleShortMediaTabUpdated(
            206,
            { url: 'https://hash-blank-ad.example/go' },
            { id: 206, url: 'https://hash-blank-ad.example/go' },
          )
        ).action,
      ).toBe('closed_ad_popup');
      expect(removedTabs).toContain(206);

      // 7c. MV3 cold-start race: onUpdated fires while onCreated is awaiting chrome.tabs.get(openerTabId).
      tabsById.set(207, { id: 207, url: 'https://race-ad.example/hit', status: 'loading' });
      const createPromise = bg.handleShortMediaTabCreated({ id: 207, openerTabId: 101, pendingUrl: 'about:blank' });
      const raceUpdateRes = await bg.handleShortMediaTabUpdated(
        207,
        { url: 'https://race-ad.example/hit' },
        { id: 207, url: 'https://race-ad.example/hit' },
      );
      await createPromise;
      expect(raceUpdateRes.action).toBe('closed_ad_popup');
      expect(removedTabs).toContain(207);

      // 7d. Trusted user-clicked visible <a target="_blank"> link is allowed once, while destructive links are refused.
      expect(bg.recordTrustedShortMediaChildClick(101, 'https://drrop.cc/d/SecretDelete')).toBe(false);
      expect(bg.recordTrustedShortMediaChildClick(101, 'https://drive.google.com/file/d/abc/view')).toBe(true);
      tabsById.set(208, { id: 208, url: 'https://drive.google.com/file/d/abc/view', status: 'loading' });
      expect(
        await bg.handleShortMediaTabCreated({
          id: 208,
          openerTabId: 101,
          pendingUrl: 'https://drive.google.com/file/d/abc/view',
        }),
      ).toBe(false);
      expect(removedTabs).not.toContain(208);

      const allowedMedia = await bg.handleShortMediaTabCreated({
        id: 203,
        openerTabId: 101,
        pendingUrl: 'https://media.r2.dev/clip.mp4',
      });
      expect(allowedMedia).toBe(false);
      expect(removedTabs).not.toContain(203);

      const noOpener = await bg.handleShortMediaTabCreated({
        id: 204,
        pendingUrl: 'https://random-site.example/',
      });
      expect(noOpener).toBe(false);
      expect(removedTabs).not.toContain(204);

      // 8. Dynamic content script registration registers both MAIN popup guard and ISOLATED click bridge.
      expect(await bg.syncShortMediaPopupGuardScript()).toBe(true);
      expect(registeredScripts).toHaveLength(2);
      expect(registeredScripts[0]).toMatchObject({
        id: 'notes-short-media-popup-guard',
        runAt: 'document_start',
        world: 'MAIN',
      });
      expect(registeredScripts[1]).toMatchObject({
        id: 'notes-short-media-click-bridge',
        runAt: 'document_start',
        world: 'ISOLATED',
      });
      store.shortMediaBlockAdPopups = false;
      expect(await bg.syncShortMediaPopupGuardScript()).toBe(false);
      expect(unregisteredIds).toContain('notes-short-media-popup-guard');
      expect(unregisteredIds).toContain('notes-short-media-click-bridge');

      // 9. MAIN-world short-media-popup-guard.js blocks window.open, Window.prototype.open, blob:, http:, destructive URLs,
      //    invisible/synthetic <a target="_blank"> click hijacks, and <form target="_blank"> ad submits.
      const fs = await import('node:fs');
      const path = await import('node:path');
      const vm = await import('node:vm');
      const guardSrc = fs.readFileSync(path.resolve('extension/short-media-popup-guard.js'), 'utf8');
      const openedUrls: string[] = [];
      const docListeners: Record<string, Array<(ev: unknown) => void>> = {};
      function MockWindow() {}
      MockWindow.prototype.open = function (url: string) {
        openedUrls.push(String(url));
        return { closed: false };
      };
      const submittedForms: unknown[] = [];
      function MockHTMLFormElement() {}
      MockHTMLFormElement.prototype.submit = function () {
        submittedForms.push(this);
      };
      const mockWindow: Record<string, unknown> = Object.assign(Object.create(MockWindow.prototype), {
        location: { href: 'https://myppt.cc/Vid001', hostname: 'myppt.cc' },
        innerWidth: 1280,
        innerHeight: 800,
        open: MockWindow.prototype.open,
      });
      vm.runInNewContext(guardSrc, {
        window: mockWindow,
        Window: MockWindow,
        HTMLFormElement: MockHTMLFormElement,
        location: mockWindow.location,
        getComputedStyle: (el: { _style?: Record<string, string> }) => el._style || { opacity: '1', visibility: 'visible', display: 'block', position: 'static' },
        document: {
          querySelector: () => null,
          addEventListener: (evt: string, fn: (ev: unknown) => void) => {
            (docListeners[evt] ||= []).push(fn);
          },
        },
        URL,
      });
      const guardedOpen = mockWindow.open as (url?: string, target?: string) => unknown;
      expect(guardedOpen('https://ad-network.example/pop', '_blank')).toBeNull();
      expect(guardedOpen('https://ad-network.example/pop', '_self')).toBeNull();
      expect(guardedOpen('about:blank', '_blank')).toBeNull();
      expect(guardedOpen('about:blank#1', '_blank')).toBeNull();
      expect(guardedOpen('blob:https://myppt.cc/abc', '_blank')).toBeNull();
      expect(guardedOpen('http://myppt.cc/Vid001', '_blank')).toBeNull();
      expect(guardedOpen('https://drrop.cc/d/SecretDelete', '_blank')).toBeNull();
      expect(MockWindow.prototype.open.call(mockWindow, 'https://ad-proto.example/pop')).toBeNull();
      expect(guardedOpen('https://cdn.myppt.cc/uploads/photo.jpg', '_blank')).not.toBeNull();
      expect(guardedOpen('https://storage.r2.dev/video.mp4', '_blank')).not.toBeNull();
      expect(guardedOpen('https://www.dcard.tw/f/talk/p/123456', '_blank')).not.toBeNull();
      expect(openedUrls).toEqual([
        'https://cdn.myppt.cc/uploads/photo.jpg',
        'https://storage.r2.dev/video.mp4',
        'https://www.dcard.tw/f/talk/p/123456',
      ]);

      // Invisible overlay <a target="_blank"> click is blocked even if isTrusted: true; visible trusted link is allowed.
      let prevented = false;
      const overlayAnchor = {
        tagName: 'A',
        textContent: ' ',
        _style: { opacity: '0.01', visibility: 'visible', display: 'block', position: 'fixed' },
        getAttribute: (k: string) => (k === 'target' ? '_blank' : k === 'href' ? 'https://pop-ad.example/' : null),
        querySelectorAll: () => [],
        closest: () => overlayAnchor,
      };
      for (const fn of docListeners.click || []) {
        fn({
          isTrusted: true,
          target: overlayAnchor,
          preventDefault: () => {
            prevented = true;
          },
          stopImmediatePropagation: () => {},
        });
      }
      expect(prevented).toBe(true);

      // Programmatic <form target="_blank" action="https://ad.example"> submit is blocked.
      const adForm = Object.assign(Object.create(MockHTMLFormElement.prototype), {
        tagName: 'FORM',
        getAttribute: (k: string) => (k === 'target' ? '_blank' : k === 'action' ? 'https://ad-form.example/go' : null),
      });
      adForm.submit();
      expect(submittedForms).toHaveLength(0);

      // 10. Execute the REAL injected unlock func from background.js to verify user_typing, expiry-date ordering,
      //     non-<form> destructive container protection, and 3-attempt sessionStorage cap.
      let capturedUnlockFn: ((code: string, canonicalUrl: string, fallbackCands: string[]) => Record<string, unknown>) | null =
        null;
      (globalThis as unknown as { chrome: { scripting: { executeScript: unknown } } }).chrome.scripting.executeScript = async (
        spec: { func?: (code: string, canonicalUrl: string, fallbackCands: string[]) => Record<string, unknown> },
      ) => {
        if (spec.func) capturedUnlockFn = spec.func;
        return [{ result: { done: true } }];
      };
      store.shortMediaAutoUnlock = true;
      await bg.handleShortMediaTabUpdated(
        101,
        { status: 'complete' },
        { id: 101, url: 'https://drrop.cc/v/DrWatch1', status: 'complete' },
      );
      expect(capturedUnlockFn).toBeTypeOf('function');

      const runUnlockInMockDom = (opts: {
        bodyText?: string;
        inputVal?: string;
        inForm?: boolean;
        btnLabel?: string;
        hasChallenge?: boolean;
        session?: Map<string, string>;
      }) => {
        const sess = opts.session ?? new Map<string, string>();
        let clickedSubmit = false;
        const submitBtn = {
          textContent: opts.btnLabel ?? '確認',
          value: '',
          hidden: false,
          offsetParent: {},
          getAttribute: (k: string) => (k === 'type' ? 'submit' : null),
          click: () => {
            clickedSubmit = true;
          },
        };
        const container = {
          hidden: false,
          offsetParent: {},
          getAttribute: () => '',
          querySelectorAll: (sel: string) => (sel.includes('button') ? [submitBtn] : [pwdInput]),
        };
        const pwdInput: Record<string, unknown> = {
          id: 'password',
          name: 'password',
          placeholder: '輸入密碼',
          value: opts.inputVal ?? '',
          hidden: false,
          offsetParent: {},
          parentElement: container,
          getAttribute: (k: string) => (k === 'type' ? 'password' : null),
          closest: (sel: string) => (opts.inForm === false ? (sel.includes('form') ? null : container) : container),
          focus: () => {},
          dispatchEvent: () => {},
        };
        const res = vm.runInNewContext(`(${capturedUnlockFn!.toString()})('DrWatch1', 'https://drrop.cc/v/DrWatch1', ['1224', '1223'])`, {
          document: {
            title: 'drrop.cc',
            cookie: '',
            body: { innerText: opts.bodyText ?? '請輸入密碼' },
            querySelector: (sel: string) => {
              if (opts.hasChallenge && sel.includes('cf-turnstile')) return {};
              if (sel.includes('input#password')) return pwdInput;
              return null;
            },
            querySelectorAll: () => [],
          },
          location: { href: 'https://drrop.cc/v/DrWatch1', origin: 'https://drrop.cc', reload: () => {} },
          sessionStorage: {
            getItem: (k: string) => sess.get(k) ?? null,
            setItem: (k: string, v: string) => sess.set(k, v),
          },
          URL,
        }) as Record<string, unknown>;
        return { res, clickedSubmit, inputValue: pwdInput.value, sess };
      };

      // Cloudflare challenge bails out immediately.
      expect(runUnlockInMockDom({ hasChallenge: true }).res).toEqual({ done: true, reason: 'challenge' });
      // User already typing a custom password is never overwritten.
      expect(runUnlockInMockDom({ inputVal: 'my-secret' }).res).toEqual({ done: true, reason: 'user_typing' });
      // Non-<form> container with a "刪除" button is treated as destructive and skipped!
      expect(runUnlockInMockDom({ inForm: false, btnLabel: '刪除檔案' }).res).toEqual({
        done: true,
        reason: 'no_password_input',
      });
      // Expiry date (`到期日: 2026-12-31`) does NOT beat Taipei today (`1224`).
      const expiryRun = runUnlockInMockDom({ bodyText: '到期日: 2026-12-31 請輸入密碼' });
      expect(expiryRun.res).toEqual({ done: false, tried: '1224' });
      expect(expiryRun.clickedSubmit).toBe(true);
      // 3-attempt cap in sessionStorage stops retrying.
      const cappedSess = new Map([['__notes_sm_tried_https://drrop.cc/v/DrWatch1', JSON.stringify(['1224', '1223', '1222'])]]);
      expect(runUnlockInMockDom({ session: cappedSess }).res).toEqual({ done: true, reason: 'max_attempts' });
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('defers automatic direct /comments API fetches, logs Cloudflare verify without duplicates across all Dcard handlers, executes content.js guards, and distinguishes 403 JSON vs Cloudflare HTML in dcard-passive-hook.js', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const prevFetch = globalThis.fetch;
    const createdTabs: string[] = [];
    const sentMessages: Array<{ tabId: number; msg: Record<string, unknown> }> = [];
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'existing-token-1234567890' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard A',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['tech_job'],
      },
      stats: { dcard: {} },
      dcardFetchLog: [],
    };
    let nextCommentReply: Record<string, unknown> = {
      ok: false,
      deferredDirectApi: true,
      source: 'passive-only',
      error: 'Skipped direct comment API call to avoid Cloudflare verification.',
    };
    let nextPostReply: Record<string, unknown> = {
      ok: false,
      blocked: true,
      status: 403,
      error: 'Dcard Cloudflare verification triggered (HTTP 403)',
    };
    let nextSubReply: Record<string, unknown> = {
      ok: false,
      blocked: true,
      status: 503,
      error: 'Dcard Cloudflare verification triggered (HTTP 503)',
    };
    let nextBoardReply: Record<string, unknown> = {
      ok: false,
      needsVerification: true,
      error: 'Dcard requires browser verification',
    };
    let nextTopicReply: Record<string, unknown> = {
      ok: false,
      blocked: true,
      status: 403,
      error: 'Dcard returned Cloudflare challenge HTML (HTTP 403)',
    };

    const runtimeMock: Record<string, unknown> = {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getManifest: () => ({ version: '0.15.2' }),
      lastError: undefined,
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: runtimeMock,
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      tabs: {
        query: async () => [
          { id: 77, url: 'https://www.dcard.tw/f/tech_job', status: 'complete', discarded: false, active: false },
        ],
        create: async (opts: { url?: string }) => {
          createdTabs.push(opts.url || '');
          return { id: 88, url: opts.url || '', status: 'complete', active: false };
        },
        remove: async () => undefined,
        sendMessage: (tabId: number, msg: Record<string, unknown>, cb: (res: unknown) => void) => {
          sentMessages.push({ tabId, msg });
          if (msg.type === 'NOTES_DCARD_FETCH_POST_COMMENTS') {
            cb(nextCommentReply);
            return;
          }
          if (msg.type === 'NOTES_DCARD_FETCH_POST') {
            cb(nextPostReply);
            return;
          }
          if (msg.type === 'NOTES_DCARD_FETCH_SUBCOMMENTS') {
            cb(nextSubReply);
            return;
          }
          if (msg.type === 'NOTES_DCARD_FETCH_BOARD') {
            cb(nextBoardReply);
            return;
          }
          if (msg.type === 'NOTES_DCARD_FETCH_TOPIC') {
            cb(nextTopicReply);
            return;
          }
          cb({ ok: false, error: 'Unexpected message' });
        },
      },
    };

    try {
      const bg = await importBackgroundModule();
      const prodSender = { frameId: 0, url: 'https://notes-app.yuncheng-dev.workers.dev/journal?vault=vault-A' };

      // 1. Auto-open SYNC_DCARD_POST_COMMENTS sets allowDirectApi: false & allowBoardHop: false on user tab,
      //    never opens a temp `/f` tab, returns deferredDirectApi: true, and logs status: 'skipped' (Passive only).
      const autoRes = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST_COMMENTS',
          payload: { vaultId: 'vault-A', url: 'https://www.dcard.tw/f/tech_job/p/256789777', title: 'Auto Comment Post' },
        },
        prodSender,
      );
      expect(autoRes.ok).toBe(false);
      expect(autoRes.deferredDirectApi).toBe(true);
      expect(createdTabs).toEqual([]);
      expect(sentMessages[0]?.msg).toMatchObject({
        type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
        allowSpaClick: true,
        allowBoardHop: false,
        allowDirectApi: false,
      });

      // 2. Manual Refresh SYNC_DCARD_POST_COMMENTS sets allowDirectApi: true and logs Cloudflare's 403 as an error: a
      //    refused request isn't a check the person can pass.
      nextCommentReply = {
        ok: false,
        blocked: true,
        status: 403,
        error: 'Dcard Cloudflare verification triggered (HTTP 403)',
      };
      const manualRes = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST_COMMENTS',
          payload: {
            vaultId: 'vault-A',
            url: 'https://www.dcard.tw/f/tech_job/p/256789777',
            title: 'Auto Comment Post',
            manual: true,
          },
        },
        prodSender,
      );
      expect(manualRes.ok).toBe(false);
      expect(manualRes.needsVerification).toBeUndefined();
      expect(sentMessages[1]?.msg).toMatchObject({
        type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
        allowDirectApi: true,
        allowBoardHop: false,
      });

      // 2b. `alreadyLoggedVerify: true` skips duplicate fetch-log entry while still returning `needsVerification: true`.
      store.stats = { dcard: {} };
      nextCommentReply = {
        ok: false,
        blocked: true,
        needsVerification: true,
        source: 'spa-passive',
        alreadyLoggedVerify: true,
        error: 'Dcard SPA triggered Cloudflare verification while loading comments.',
      };
      const dedupRes = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POST_COMMENTS',
          payload: {
            vaultId: 'vault-A',
            url: 'https://www.dcard.tw/f/tech_job/p/256789777',
            title: 'Auto Comment Post',
            manual: true,
          },
        },
        prodSender,
      );
      expect(dedupRes.needsVerification).toBe(true);

      // 3. SYNC_DCARD_POST, SYNC_DCARD_POSTS_BATCH, FETCH_DCARD_SUBCOMMENTS, SYNC_DCARD_BOARDS, and FETCH_DCARD_TOPIC all log it; only a board's page
      //    that stays on the check asks for verification.
      store.stats = { dcard: {} };
      const postRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', url: 'https://www.dcard.tw/f/tech_job/p/256789778', manual: true } },
        prodSender,
      );
      expect(postRes.needsVerification).toBeUndefined();
      expect(postRes.ok).toBe(false);

      store.stats = { dcard: {} };
      const batchRes = await bg.handleWebBridgeMessage(
        {
          action: 'SYNC_DCARD_POSTS_BATCH',
          payload: { vaultId: 'vault-A', posts: [{ url: 'https://www.dcard.tw/f/tech_job/p/256789779' }] },
        },
        prodSender,
      );
      expect(batchRes.needsVerification).toBeUndefined();
      expect(batchRes.ok).toBe(false);

      store.stats = { dcard: {} };
      const subRes = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_SUBCOMMENTS', payload: { vaultId: 'vault-A', postId: '256789778', floor: 3 } },
        prodSender,
      );
      expect(subRes.needsVerification).toBeUndefined();
      expect(subRes.ok).toBe(false);

      store.stats = { dcard: {} };
      const boardRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_BOARDS', payload: { vaultId: 'vault-A', boards: ['tech_job'] } },
        prodSender,
      );
      expect(boardRes.needsVerification).toBe(true);

      store.stats = { dcard: {} };
      const topicRes = await bg.handleWebBridgeMessage(
        { action: 'FETCH_DCARD_TOPIC', payload: { vaultId: 'vault-A', topic: '面試' } },
        prodSender,
      );
      expect(topicRes.needsVerification).toBeUndefined();
      expect(topicRes.ok).toBe(false);

      // 4. A refused request on Dcard's page only pauses automatic sync; a page that stays on the check sets
      //    `stats.dcard.needsVerification`. Both are logged, and fail closed on sender.id mismatch, undefined runtime.id, non-Dcard URLs, or subframes.
      const dispatchRuntimeMsg = (msg: Record<string, unknown>, sender: Record<string, unknown>) =>
        new Promise<unknown>((resolve) => {
          const handled = bg.handleExtensionRuntimeMessage(msg, sender, resolve);
          if (!handled) {
            // Synchronous handlers either called sendResponse or rejected silently (returns false).
            setTimeout(() => resolve({ rejected: true }), 5);
          }
        });

      // Undefined runtime.id must fail closed even when sender.id is also undefined!
      const savedRuntimeId = runtimeMock.id;
      runtimeMock.id = undefined;
      expect(
        bg.handleExtensionRuntimeMessage(
          { type: 'NOTES_DCARD_PASSIVE_VERIFY', status: 403 },
          { frameId: 0, tab: { url: 'https://www.dcard.tw/f' } },
          () => {},
        ),
      ).toBe(false);
      runtimeMock.id = savedRuntimeId;

      // Mismatched sender.id fails closed.
      expect(
        bg.handleExtensionRuntimeMessage(
          { type: 'NOTES_DCARD_PASSIVE_VERIFY', status: 403 },
          { id: 'other-extension-id', frameId: 0, tab: { url: 'https://www.dcard.tw/f' } },
          () => {},
        ),
      ).toBe(false);

      const rejectedEvil = await dispatchRuntimeMsg(
        { type: 'NOTES_DCARD_PASSIVE_VERIFY', status: 403, endpointKind: 'comments', postId: '256789778' },
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', frameId: 0, tab: { url: 'https://evil.example/f' } },
      );
      expect(rejectedEvil).toEqual({ ok: false });

      const rejectedSubframe = await dispatchRuntimeMsg(
        { type: 'NOTES_DCARD_PAGE_CHALLENGE', url: 'https://www.dcard.tw/f/tech_job' },
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', frameId: 2, tab: { url: 'https://www.dcard.tw/f/tech_job' } },
      );
      expect(rejectedSubframe).toEqual({ ok: false });

      store.stats = { dcard: {} };
      const acceptedPassive = await dispatchRuntimeMsg(
        { type: 'NOTES_DCARD_PASSIVE_VERIFY', status: 403, endpointKind: 'comments', postId: '256789778', htmlResponse: true },
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', frameId: 0, tab: { url: 'https://www.dcard.tw/f/tech_job' } },
      );
      expect(acceptedPassive).toEqual({ ok: true });
      const afterRefusal = (store.stats as { dcard: { needsVerification?: boolean; cooldownUntil?: number } }).dcard;
      expect(afterRefusal.needsVerification).toBeFalsy();
      expect(afterRefusal.cooldownUntil).toBeGreaterThan(Date.now());

      store.stats = { dcard: {} };
      const acceptedChallenge = await dispatchRuntimeMsg(
        { type: 'NOTES_DCARD_PAGE_CHALLENGE', url: 'https://www.dcard.tw/f/tech_job/p/256789778' },
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', frameId: 0, tab: { url: 'https://www.dcard.tw/f/tech_job/p/256789778' } },
      );
      expect(acceptedChallenge).toEqual({ ok: true });
      expect((store.stats as { dcard: { needsVerification?: boolean } }).dcard.needsVerification).toBe(true);

      await new Promise((r) => setTimeout(r, 30));
      const logs = (store.dcardFetchLog as Array<{ kind: string; status: string; source: string; message?: string }>) ?? [];
      expect(logs.filter((l) => l.kind === 'comments' && l.status === 'skipped' && l.source === 'passive-only')).toHaveLength(1);
      // Exact count = 3 (manual 403 + subcomments 503 + passive verify; `alreadyLoggedVerify: true` did NOT duplicate!).
      expect(logs.filter((l) => l.kind === 'comments' && l.status === 'error')).toHaveLength(3);
      // Post 403 + batch 403 are errors; only the page's check is a `verify`.
      expect(logs.filter((l) => l.kind === 'post' && l.status === 'error')).toHaveLength(2);
      expect(logs.filter((l) => l.kind === 'post' && l.status === 'verify')).toHaveLength(1);
      expect(logs.filter((l) => l.kind === 'board' && l.status === 'verify')).toHaveLength(1);
      expect(logs.filter((l) => l.kind === 'topic' && l.status === 'error')).toHaveLength(1);

      // 5. Execute the REAL `extension/dcard-passive-hook.js` to verify:
      //    - 403 HTML / 200 HTML / 503 HTML emit `kind: 'verify'` (with topic/postId)
      //    - Dcard's own 403 `application/json` (18+/login-gated), 404, and 200 JSON do NOT emit `kind: 'verify'`
      //    - `preReadyQueue` preserves `verify` alerts even when >10 normal events arrive before `READY_CHANNEL`!
      const hookSrc = readFileSync(resolve(process.cwd(), 'extension/dcard-passive-hook.js'), 'utf8');
      const posted: Array<Record<string, unknown>> = [];
      const winListeners: Array<(ev: Record<string, unknown>) => void> = [];
      let nextMockFetchRes: { status: number; headers: Map<string, string>; body: string } = {
        status: 403,
        headers: new Map([['content-type', 'application/json; charset=utf-8']]),
        body: '{"error":1205,"message":"Age restricted"}',
      };
      class MockXHR {
        status = 200;
        responseType = '';
        responseText = '';
        response: unknown = null;
        private listeners: Array<() => void> = [];
        private hdrs = new Map<string, string>();
        open(_m: string, _u: string) {}
        addEventListener(_ev: string, fn: () => void) {
          this.listeners.push(fn);
        }
        getResponseHeader(name: string) {
          return this.hdrs.get(name.toLowerCase()) ?? null;
        }
        send() {
          this.status = 503;
          this.hdrs.set('content-type', 'text/html');
          for (const fn of this.listeners) fn();
        }
      }
      const win: Record<string, unknown> = {
        addEventListener: (_t: string, fn: (ev: Record<string, unknown>) => void) => winListeners.push(fn),
        postMessage: (data: Record<string, unknown>) => posted.push(data),
        fetch: () =>
          Promise.resolve({
            status: nextMockFetchRes.status,
            headers: { get: (k: string) => nextMockFetchRes.headers.get(k.toLowerCase()) ?? null },
            clone: () => ({ text: () => Promise.resolve(nextMockFetchRes.body) }),
          }),
        XMLHttpRequest: MockXHR,
      };
      const ctx = {
        window: win,
        globalThis: win,
        location: { origin: 'https://www.dcard.tw' },
        URL,
        Symbol,
        Object,
        Array,
        Number,
        String,
        JSON,
        setTimeout: () => 0,
        clearTimeout: () => {},
      };
      vm.runInNewContext(hookSrc, ctx);

      // 403 JSON (18+/login-gated) and 404 must NOT emit verify!
      await (win.fetch as (u: string) => Promise<unknown>)('/service/api/v2/posts/256789778/comments?limit=30');
      nextMockFetchRes = {
        status: 404,
        headers: new Map([['content-type', 'application/json']]),
        body: '{"error":1201}',
      };
      await (win.fetch as (u: string) => Promise<unknown>)('/service/api/v2/posts/256789778/comments?limit=30');
      expect(posted.filter((p) => p.kind === 'verify')).toHaveLength(0);

      // Real Cloudflare 403 HTML, 200 HTML, and XHR 503 HTML MUST emit verify (preserving `topic` too)!
      nextMockFetchRes = {
        status: 403,
        headers: new Map([['content-type', 'text/html; charset=utf-8'], ['cf-mitigated', 'challenge']]),
        body: '<html>Just a moment...</html>',
      };
      await (win.fetch as (u: string) => Promise<unknown>)('/service/api/v2/topics/%E9%9D%A2%E8%A9%A6/posts?limit=20');
      nextMockFetchRes = {
        status: 200,
        headers: new Map([['content-type', 'text/html; charset=utf-8']]),
        body: '<html>Cloudflare challenge</html>',
      };
      await (win.fetch as (u: string) => Promise<unknown>)('/service/api/v2/posts/256789778/comments?limit=30');

      const xhr = new (win.XMLHttpRequest as unknown as new () => MockXHR)();
      xhr.open('GET', '/service/api/v2/posts/256789778/comments?limit=30');
      xhr.send();
      await new Promise((r) => setTimeout(r, 10));

      expect(posted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ channel: 'notes-dcard-passive', kind: 'verify', status: 403, endpointKind: 'topic', topic: '面試', htmlResponse: true }),
          expect.objectContaining({ channel: 'notes-dcard-passive', kind: 'verify', status: 200, endpointKind: 'comments', postId: '256789778', htmlResponse: true }),
          expect.objectContaining({ channel: 'notes-dcard-passive', kind: 'verify', status: 503, endpointKind: 'comments', postId: '256789778', htmlResponse: true }),
        ]),
      );

      // Flood >10 normal 200 JSON responses BEFORE READY_CHANNEL, then send READY_CHANNEL and confirm `verify` survived eviction!
      nextMockFetchRes = {
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        body: JSON.stringify([{ id: 1, floor: 1, content: 'hi' }]),
      };
      for (let i = 0; i < 12; i++) {
        await (win.fetch as (u: string) => Promise<unknown>)(`/service/api/v2/posts/25678977${i}/comments?limit=30`);
      }
      await new Promise((r) => setTimeout(r, 10));
      const beforeReadyCount = posted.length;
      for (const fn of winListeners) {
        fn({ source: win, origin: 'https://www.dcard.tw', data: { channel: 'notes-dcard-passive-ready' } });
      }
      const replayed = posted.slice(beforeReadyCount);
      expect(replayed.some((p) => p.kind === 'verify')).toBe(true);

      // 6. Execute the REAL `extension/content.js` in a sandbox to test `allowDirectApi: false`,
      //    403 JSON vs 403 HTML classification, active-tab no-scroll guard, and manual Refresh non-staleness!
      const extractorsSrc = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
      const contentSrc = readFileSync(resolve(process.cwd(), 'extension/content.js'), 'utf8');
      let contentMsgHandler:
        | ((msg: Record<string, unknown>, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
        | null = null;
      const contentFetchCalls: string[] = [];
      let contentScrollCalls = 0;
      let contentFetchReply: { status: number; ct: string; body: string } = {
        status: 403,
        ct: 'application/json',
        body: '{"error":1205}',
      };
      const contentWin: Record<string, unknown> = {
        addEventListener: () => {},
        removeEventListener: () => {},
        postMessage: () => {},
        scrollTo: () => {
          contentScrollCalls++;
        },
        scrollBy: () => {
          contentScrollCalls++;
        },
        scrollY: 0,
        innerHeight: 900,
      };
      contentWin.top = contentWin;
      const makeMockEl = () => ({
        scrollHeight: 2000,
        innerText: '',
        textContent: '',
        children: [],
        childNodes: [],
        getAttribute: () => null,
        hasAttribute: () => false,
        closest: () => null,
        matches: () => false,
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: () => [],
      });
      const contentSandbox: Record<string, unknown> = {
        window: contentWin,
        globalThis: contentWin,
        self: contentWin,
        location: { href: 'https://www.dcard.tw/f/tech_job/p/256789888', origin: 'https://www.dcard.tw', pathname: '/f/tech_job/p/256789888' },
        document: {
          title: 'Dcard',
          visibilityState: 'visible',
          addEventListener: () => {},
          documentElement: makeMockEl(),
          head: makeMockEl(),
          body: makeMockEl(),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        chrome: {
          runtime: {
            id: 'ext-test',
            onMessage: {
              addListener: (fn: (msg: Record<string, unknown>, sender: unknown, sendResponse: (res: unknown) => void) => boolean) => {
                contentMsgHandler = fn;
              },
            },
            sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.({ ok: true }),
          },
          storage: {
            local: { get: (_k: unknown, cb?: (d: Record<string, unknown>) => void) => cb?.({ tokens: { dcard: 'tok' }, autoCapture: {} }) },
            onChanged: { addListener: () => {} },
          },
        },
        fetch: (url: string) => {
          contentFetchCalls.push(String(url));
          return Promise.resolve({
            ok: contentFetchReply.status >= 200 && contentFetchReply.status < 300,
            status: contentFetchReply.status,
            headers: {
              get: (k: string) => (k.toLowerCase() === 'content-type' ? contentFetchReply.ct : null),
            },
            json: () => Promise.resolve(JSON.parse(contentFetchReply.body)),
          });
        },
        URL,
        Date,
        Math,
        Set,
        Map,
        RegExp,
        Number,
        String,
        Array,
        Object,
        JSON,
        Promise,
        Error,
        TypeError,
        encodeURIComponent,
        decodeURIComponent,
        Event: class {},
        setTimeout: (fn: () => void) => {
          fn();
          return 0;
        },
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
      };
      vm.runInNewContext(extractorsSrc, contentSandbox);
      vm.runInNewContext(contentSrc, contentSandbox);
      expect(contentMsgHandler).toBeTypeOf('function');

      const askContent = (msg: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve) => {
          contentMsgHandler!(msg, {}, (res) => resolve(res as Record<string, unknown>));
        });

      // Auto-open (`allowDirectApi: false`) on an active post tab: makes ZERO direct API calls and ZERO scroll jumps!
      const cAuto = await askContent({
        type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
        postId: '256789888',
        forum: 'tech_job',
        manual: false,
        allowSpaClick: false,
        allowDirectApi: false,
      });
      expect(cAuto).toEqual({
        ok: false,
        deferredDirectApi: true,
        source: 'passive-only',
        error: expect.any(String),
      });
      expect(contentFetchCalls).toHaveLength(0);
      expect(contentScrollCalls).toBe(0);

      // Manual Refresh (`allowDirectApi: true`) hitting Dcard 403 JSON does NOT set `blocked: true` (no fake Cloudflare verify!).
      const cJson403 = await askContent({
        type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
        postId: '256789888',
        forum: 'tech_job',
        manual: true,
        allowSpaClick: false,
        allowDirectApi: true,
      });
      expect(cJson403.ok).toBe(false);
      expect(cJson403.blocked).toBeUndefined();
      expect(contentFetchCalls).toHaveLength(1);

      // Manual Refresh hitting Cloudflare 403 HTML DOES set `blocked: true` with exact challenge HTML message!
      contentFetchReply = { status: 403, ct: 'text/html; charset=utf-8', body: '<html>Just a moment...</html>' };
      const cHtml403 = await askContent({
        type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
        postId: '256789888',
        forum: 'tech_job',
        manual: true,
        allowSpaClick: false,
        allowDirectApi: true,
      });
      expect(cHtml403.ok).toBe(false);
      expect(cHtml403.blocked).toBe(true);
      expect(String(cHtml403.error || '')).toMatch(/challenge HTML.*403/i);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it('popup-scoped fetch log handlers enforce extension-page sender & vault scoping, and popup.js renders tabbed logs without boards/sync button', async () => {
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const extId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const store: Record<string, unknown> = {
      pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
      tokens: { dcard: 'tok-dcard' },
      dcardConfig: {
        vaultId: 'vault-A',
        spaceName: 'Dcard 討論',
        pushUrl: 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push',
        boards: ['relationship', 'tech_job'],
      },
      stats: {
        dcard: { lastSyncedAt: Date.now() - 120_000, totalImported: 42, needsVerification: true },
        shortMediaPopupsBlocked: 3,
      },
      dcardFetchLog: [
        {
          id: 'log-1',
          at: Date.now() - 30_000,
          vaultId: 'vault-A',
          kind: 'comments',
          target: '工程師面試心得分享',
          source: 'passive-only',
          status: 'skipped',
          message: 'Deferred to avoid Cloudflare verify',
        },
        {
          id: 'log-2',
          at: Date.now() - 60_000,
          vaultId: 'vault-A',
          kind: 'board',
          target: 'tech_job',
          source: 'passive',
          status: 'ok',
          imported: 5,
          updated: 2,
        },
        {
          id: 'log-3',
          at: Date.now() - 90_000,
          vaultId: 'vault-B',
          kind: 'post',
          target: 'Other Vault Post',
          source: 'passive',
          status: 'ok',
        },
      ],
    };

    const runtimeMock: Record<string, unknown> = {
      id: extId,
      getURL: (p = '') => `chrome-extension://${extId}/${String(p).replace(/^\//, '')}`,
      getManifest: () => ({ version: '0.15.6' }),
      lastError: undefined,
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: runtimeMock,
      storage: {
        local: {
          get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
          set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      alarms: { clear: async () => undefined, create: async () => undefined },
      tabs: { query: async () => [], create: async () => ({ id: 1 }) },
    };

    try {
      const bg = await importBackgroundModule();
      const callBg = (msg: Record<string, unknown>, sender: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const asyncPending = bg.handleExtensionRuntimeMessage(msg, sender, (res: unknown) =>
            resolve(res as Record<string, unknown>),
          );
          if (!asyncPending) {
            setTimeout(() => resolve({ ok: false, syncRejected: true }), 5);
          }
        });

      const popupSender = { id: extId, url: `chrome-extension://${extId}/popup.html` };
      const tabSender = { id: extId, tab: { id: 9, url: 'https://www.dcard.tw/f' }, url: 'https://www.dcard.tw/f' };
      const wrongExtSender = { id: 'cccccccccccccccccccccccccccccccc', url: `chrome-extension://${extId}/popup.html` };

      // 1. Unauthorized senders cannot read or clear fetch logs.
      expect(await callBg({ type: 'NOTES_DCARD_GET_FETCH_LOG' }, tabSender)).toMatchObject({ ok: false });
      expect(await callBg({ type: 'NOTES_DCARD_GET_FETCH_LOG' }, wrongExtSender)).toMatchObject({ ok: false });
      expect(await callBg({ type: 'NOTES_DCARD_CLEAR_FETCH_LOG' }, tabSender)).toMatchObject({ ok: false });

      // 2. Popup sender reads only vault-A logs (vault-B excluded).
      const getRes = await callBg({ type: 'NOTES_DCARD_GET_FETCH_LOG', limit: 100 }, popupSender);
      expect(getRes.ok).toBe(true);
      expect((getRes.logs as Array<{ id: string }>).map((l) => l.id)).toEqual(['log-1', 'log-2']);

      // 3. Verify popup.html structure: no board chips, no syncDcardBgBtn, 3 tabs present.
      const popupHtml = readFileSync(resolve(process.cwd(), 'extension/popup.html'), 'utf8');
      expect(popupHtml).not.toContain('dcardBoardChips');
      expect(popupHtml).not.toContain('syncDcardBgBtn');
      expect(popupHtml).toContain('id="tab-logs"');
      expect(popupHtml).toContain('id="tab-features"');
      expect(popupHtml).toContain('id="tab-settings"');

      // 4. Execute REAL `extension/popup.js` with a lightweight DOM built from popup.html IDs & filter pills.
      class MockEl {
        tagName: string;
        id: string;
        hidden = false;
        disabled = false;
        checked = false;
        value = '';
        tabIndex = 0;
        title = '';
        dateTime = '';
        focused = false;
        private _text = '';
        children: MockEl[] = [];
        attrs = new Map<string, string>();
        classes = new Set<string>();
        listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
        classList = {
          add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
          toggle: (name: string, force?: boolean) => {
            const on = force === undefined ? !this.classes.has(name) : !!force;
            if (on) this.classes.add(name);
            else this.classes.delete(name);
            return on;
          },
          contains: (name: string) => this.classes.has(name),
        };
        constructor(tag: string, id = '') {
          this.tagName = tag.toUpperCase();
          this.id = id;
        }
        set className(v: string) {
          this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
        }
        get className() {
          return [...this.classes].join(' ');
        }
        set textContent(v: string) {
          this._text = String(v ?? '');
          if (this._text === '') this.children = [];
        }
        get textContent(): string {
          return this.children.length ? this.children.map((c) => c.textContent).join(' ') : this._text;
        }
        appendChild(child: MockEl) {
          this.children.push(child);
          return child;
        }
        setAttribute(k: string, v: string) {
          this.attrs.set(k, String(v));
        }
        getAttribute(k: string) {
          return this.attrs.get(k) ?? null;
        }
        addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(fn);
          this.listeners.set(type, list);
        }
        dispatch(type: string, ev: Record<string, unknown> = {}) {
          for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => {}, ...ev });
        }
        focus() {
          this.focused = true;
        }
      }

      const byId = new Map<string, MockEl>();
      for (const m of popupHtml.matchAll(/id="([^"]+)"/g)) {
        const id = m[1];
        if (!byId.has(id)) byId.set(id, new MockEl('div', id));
      }
      const filterPills = ['all', 'board', 'post', 'comments', 'topic'].map((kind) => {
        const el = new MockEl('button');
        el.setAttribute('data-log-kind', kind);
        el.setAttribute('aria-pressed', kind === 'all' ? 'true' : 'false');
        return el;
      });
      const openedUrls: string[] = [];
      const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];

      const popupSandbox: Record<string, unknown> = {
        document: {
          getElementById: (id: string) => byId.get(id) ?? null,
          querySelectorAll: (sel: string) => (sel === '[data-log-kind]' ? filterPills : []),
          createElement: (tag: string) => new MockEl(tag),
        },
        chrome: {
          runtime: {
            ...runtimeMock,
            sendMessage: (msg: Record<string, unknown>, cb?: (res: unknown) => void) => {
              void callBg(msg, popupSender).then((res) => cb?.(res));
            },
          },
          storage: {
            local: {
              get: async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, store[k]])),
              set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
            },
            onChanged: {
              addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => storageListeners.push(fn),
            },
          },
          tabs: {
            query: async () => [{ id: 12, url: 'https://www.instagram.com/' }],
            create: async (opts: { url?: string }) => {
              openedUrls.push(opts.url || '');
              return { id: 99 };
            },
            sendMessage: (_id: number, _m: unknown, cb?: (r: unknown) => void) => cb?.({ count: 3 }),
          },
          permissions: { contains: async () => true, request: async () => true },
        },
        URL,
        Date,
        Math,
        Set,
        Map,
        Number,
        String,
        Array,
        Object,
        JSON,
        Promise,
        Error,
        encodeURIComponent,
        setTimeout,
        clearTimeout,
      };
      popupSandbox.globalThis = popupSandbox;
      popupSandbox.window = popupSandbox;

      const extractorsSrc = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
      const popupSrc = readFileSync(resolve(process.cwd(), 'extension/popup.js'), 'utf8');
      vm.runInNewContext(extractorsSrc, popupSandbox);
      vm.runInNewContext(popupSrc, popupSandbox);
      await new Promise((r) => setTimeout(r, 30));

      // Default tab is Logs, space title & verify alert bar & both vault-A logs render, Clear is visible!
      expect(byId.get('panel-logs')?.hidden).toBe(false);
      expect(byId.get('panel-features')?.hidden).toBe(true);
      expect(byId.get('panel-settings')?.hidden).toBe(true);
      expect(byId.get('dcardSpaceTitle')?.textContent).toBe('Dcard 討論');
      expect(byId.get('dcardBgBadge')?.textContent).toBe('Verify');
      expect(byId.get('dcardAlertBar')?.hidden).toBe(false);
      expect(byId.get('fetchLogList')?.children).toHaveLength(2);
      expect(byId.get('clearLogsBtn')?.hidden).toBe(false);
      expect(byId.get('versionFooter')?.textContent).toBe('v0.15.6');

      // Clicking "Settings in Notes ↗" opens the paired Dcard Space feeds URL.
      byId.get('openNotesBtn')?.dispatch('click');
      expect(openedUrls).toEqual(['https://notes-app.yuncheng-dev.workers.dev/vault/vault-A/feeds']);

      // Filtering by "Comments" shows only the comments log and updates aria-pressed.
      filterPills[3]!.dispatch('click');
      expect(filterPills[3]!.getAttribute('aria-pressed')).toBe('true');
      expect(filterPills[0]!.getAttribute('aria-pressed')).toBe('false');
      expect(byId.get('fetchLogList')?.children).toHaveLength(1);
      expect(byId.get('fetchLogList')?.children[0]?.textContent).toContain('工程師面試心得分享');

      // Keyboard navigation: ArrowRight from Logs moves to Features and focuses tab-features.
      byId.get('tab-logs')?.dispatch('keydown', { key: 'ArrowRight' });
      expect(byId.get('panel-features')?.hidden).toBe(false);
      expect(byId.get('panel-logs')?.hidden).toBe(true);
      expect(byId.get('tab-features')?.focused).toBe(true);
      expect(byId.get('shortMediaBadge')?.textContent).toBe('3 blocked');

      // Switch back to Logs and click Clear: clears vault-A logs while preserving vault-B logs!
      byId.get('tab-logs')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 20));
      byId.get('clearLogsBtn')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 30));

      expect(byId.get('fetchLogList')?.hidden).toBe(true);
      expect(byId.get('fetchLogEmpty')?.hidden).toBe(false);
      expect(byId.get('clearLogsBtn')?.hidden).toBe(true);
      const remaining = (store.dcardFetchLog as Array<{ id: string; vaultId: string }>) ?? [];
      expect(remaining.map((l) => l.id)).toEqual(['log-3']);

      // 5. Pass 3 regression: unpaired / Reset Dcard pairing MUST NOT leak or wipe other vaults' logs!
      filterPills[0]!.dispatch('click');
      store.dcardFetchLog = [
        { id: 'vB-1', at: Date.now() - 10_000, vaultId: 'vault-B', kind: 'post', target: 'Vault B Post', source: 'passive', status: 'ok' },
        { id: 'unscoped-1', at: Date.now() - 20_000, vaultId: null, kind: 'board', target: 'unscoped', source: 'passive', status: 'ok' },
      ];
      byId.get('resetDcardPairingBtn')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 30));
      expect(byId.get('dcardSettingsMsg')?.hidden).toBe(false);
      // Only unscoped log is visible; vault-B log is NOT leaked.
      expect(byId.get('fetchLogList')?.children).toHaveLength(1);
      expect(byId.get('fetchLogList')?.children[0]?.textContent).toContain('unscoped');
      // Clearing while unpaired wipes only unscoped logs and preserves vault-B!
      byId.get('clearLogsBtn')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 30));
      expect(((store.dcardFetchLog as Array<{ id: string }>) ?? []).map((l) => l.id)).toEqual(['vB-1']);

      // 6. Developer Dcard link-domain tracker: strictly opt-in, rejects untrusted/subframe/non-tab/dcard.tw, records hostnames only, supports copy & clear.
      const notesTabSender = {
        id: extId,
        frameId: 0,
        tab: { id: 50, url: 'https://notes-app.yuncheng-dev.workers.dev/journal?vault=vault-A' },
        url: 'https://notes-app.yuncheng-dev.workers.dev/journal?vault=vault-A',
      };
      const evilTabSender = {
        id: extId,
        frameId: 0,
        tab: { id: 51, url: 'https://evil.example/' },
        url: 'https://evil.example/',
      };
      // Off by default -> does not record.
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'newsite.tw' }, notesTabSender),
      ).toEqual({ ok: true, recorded: false });
      expect(store.devDcardLinkHosts).toBeUndefined();

      // Enable developer tracking toggle in popup.
      byId.get('tab-features')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 20));
      byId.get('devTrackLinksCheck')!.checked = true;
      byId.get('devTrackLinksCheck')?.dispatch('change');
      await new Promise((r) => setTimeout(r, 20));
      expect(store.devTrackDcardLinks).toBe(true);

      // Untrusted origin, subframe, dcard.tw, localhost, IP, and Notes own origin are rejected/ignored.
      expect(await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'newsite.tw' }, evilTabSender)).toEqual({
        ok: false,
      });
      expect(
        await callBg(
          { type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'newsite.tw' },
          { ...notesTabSender, frameId: 2 },
        ),
      ).toEqual({ ok: false });
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'www.dcard.tw' }, notesTabSender),
      ).toEqual({ ok: true, recorded: false });
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: '127.0.0.1' }, notesTabSender),
      ).toEqual({ ok: true, recorded: false });
      expect(
        await callBg(
          { type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'notes-app.yuncheng-dev.workers.dev' },
          notesTabSender,
        ),
      ).toEqual({ ok: true, recorded: false });

      // Valid external hosts normalize `www.`, increment count, and classify liurl.cc/urlo.cc as Supported vs unknown as New!
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'www.newimg.tw' }, notesTabSender),
      ).toEqual({ ok: true, recorded: true, host: 'newimg.tw' });
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'newimg.tw' }, notesTabSender),
      ).toEqual({ ok: true, recorded: true, host: 'newimg.tw' });
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'liurl.cc' }, notesTabSender),
      ).toEqual({ ok: true, recorded: true, host: 'liurl.cc' });
      expect(
        await callBg({ type: 'NOTES_DEV_RECORD_DCARD_LINK_HOST', host: 'urlo.cc' }, notesTabSender),
      ).toEqual({ ok: true, recorded: true, host: 'urlo.cc' });

      // Unauthorized tab cannot read/clear dev hosts; popup can.
      expect(await callBg({ type: 'NOTES_DEV_GET_DCARD_LINK_HOSTS' }, tabSender)).toMatchObject({ ok: false });
      expect(await callBg({ type: 'NOTES_DEV_CLEAR_DCARD_LINK_HOSTS' }, tabSender)).toMatchObject({ ok: false });

      // Trigger storage live update in popup and verify New/Supported badges & counts!
      for (const fn of storageListeners) fn({ devDcardLinkHosts: { newValue: store.devDcardLinkHosts } }, 'local');
      await new Promise((r) => setTimeout(r, 30));
      expect(byId.get('devTrackLinksBadge')?.textContent).toBe('1 new');
      const devRows = byId.get('devLinkList')?.children ?? [];
      expect(devRows).toHaveLength(3);
      expect(devRows[0]?.textContent).toContain('newimg.tw');
      expect(devRows[0]?.textContent).toContain('New');
      expect(devRows[0]?.textContent).toContain('2×');
      expect(devRows.some((r) => r.textContent.includes('liurl.cc') && r.textContent.includes('Supported'))).toBe(true);
      expect(devRows.some((r) => r.textContent.includes('urlo.cc') && r.textContent.includes('Supported'))).toBe(true);

      // Clear tracked domains via popup Clear button.
      byId.get('clearDevLinksBtn')?.dispatch('click');
      await new Promise((r) => setTimeout(r, 30));
      expect(byId.get('devLinkListWrap')?.hidden).toBe(true);
      expect(store.devDcardLinkHosts).toEqual([]);

      // 7. Verify extractors.js dedupes sticker-assets + megapx-assets duplicates preferring sticker-assets.
      const extApi = (popupSandbox as { NotesFeedExtractors: Record<string, (...args: unknown[]) => unknown> })
        .NotesFeedExtractors;
      const stickerUuid = '11223344-5566-7788-99aa-bbccddeeff00';
      const extractedPost = extApi.extractDcardApiPost({
        id: 262699999,
        title: 'Sticker Dedup Test',
        content: `Hello https://sticker-assets.dcard.tw/images/${stickerUuid}/orig.png`,
        forumAlias: 'tech_job',
        mediaMeta: [
          {
            type: 'image/sticker',
            url: `https://sticker-assets.dcard.tw/images/${stickerUuid}/orig.png`,
            normalizedUrl: `https://megapx-assets.dcard.tw/images/${stickerUuid}/full.jpeg`,
          },
        ],
      }) as { images?: string[] };
      expect(extractedPost.images).toEqual([`https://sticker-assets.dcard.tw/images/${stickerUuid}/orig.png`]);
    } finally {
      if (prevChrome === undefined) delete (globalThis as unknown as { chrome?: unknown }).chrome;
      else (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });
});
