import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';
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
      //    - Records 45-min cooldownUntil + needsVerification
      //    - NEVER opens a new temp tab or calls chrome.tabs.update to cold-navigate the post URL!
      sentTabMessages.length = 0;
      mockTabReply = () => ({ ok: false, blocked: true, error: 'Dcard API returned 403' });
      const blockedRes = await bg.handleWebBridgeMessage(
        { action: 'SYNC_DCARD_POST', payload: { vaultId: 'vault-A', postId: '256789101', forum: 'tech_job' } },
        prodSender,
      );
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.blocked).toBe(true);
      expect(blockedRes.needsVerification).toBe(true);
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
});
