import { describe, expect, it } from 'vitest';
import { createApp } from '../../server/app';
import { createTestDb } from '../../server/testDb';
import { MemoryStore } from '../storage/memoryStore';
import { CardRepository } from '../storage/repository';
import { jsonCodec } from '../storage/types';
import { SyncAuthExpired, SyncEngine, SyncOffline, type SyncTransport } from '../sync/engine';
import type { PullResponse, PushResult, SessionInfo, SharedResponse } from '../sync/protocol';
import { plainText } from './content';
import {
  MAX_DCARD_COMMENTS,
  parseDcardPostUrl,
  sanitizeDcardAvatarUrl,
  sanitizeDcardComments,
  sanitizeDcardQuotedPosts,
} from './dcardParser';
import {
  cleanHttpUrl,
  discoverFeedLinks,
  extractImagesFromHtml,
  parseFeedDocument,
  safeHttpHref,
} from './feedParser';
import { toMarkdown, toPlainText } from './markdown';
import { fromMarkdown } from './markdownIn';
import {
  extractPttCommentMedia,
  parsePttArticleHtml,
  parsePttArticleUrl,
  parsePttBoardIndex,
  parsePttBoardUrl,
  parsePttBodyHtmlToDoc,
} from './pttParser';
import { reflowPttDoc, reflowPttPlainLines } from './pttReflow';
import { parsePttAnsiText } from './pttStyle';
import { extractShortMediaLinksFromDocs, parseShortMediaLink } from './shortMediaLink';
import type { JSONNode, Vault } from './types';

/** Fast, deterministic 32-bit PRNG (Mulberry32) so every fuzz run is 100% reproducible. */
function createRng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(p = 0.5): boolean {
      return next() < p;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)];
    },
  };
}

type Rng = ReturnType<typeof createRng>;

const UNSAFE_SCHEME_RE = /^\s*(?:javascript|vbscript|data|file|blob):/i;
const PRIVATE_HOST_RE = /^(?:localhost|127\.|10\.|169\.254\.|192\.168\.|\[?::1\]?)/i;

function assertSafeHttpUrl(url: string | null | undefined, context: string, opts: { publicOnly?: boolean; httpsOnly?: boolean; noSvg?: boolean } = {}) {
  if (!url) return;
  expect(UNSAFE_SCHEME_RE.test(url), `${context}: unsafe scheme in ${url}`).toBe(false);
  const parsed = new URL(url);
  if (opts.httpsOnly) {
    expect(parsed.protocol, `${context}: expected https in ${url}`).toBe('https:');
  } else {
    expect(parsed.protocol === 'https:' || parsed.protocol === 'http:', `${context}: non-http(s) URL ${url}`).toBe(true);
  }
  expect(parsed.username, `${context}: embedded username in ${url}`).toBe('');
  expect(parsed.password, `${context}: embedded password in ${url}`).toBe('');
  if (opts.publicOnly) {
    expect(PRIVATE_HOST_RE.test(parsed.hostname), `${context}: private/local host leaked in ${url}`).toBe(false);
  }
  if (opts.noSvg) {
    expect(/\.svg(?:[?#]|$)/i.test(parsed.pathname), `${context}: SVG URL leaked in ${url}`).toBe(false);
  }
}

function collectDocLinks(node: JSONNode | null | undefined, out: string[] = []): string[] {
  if (!node) return out;
  if (node.type === 'text' && Array.isArray(node.marks)) {
    for (const m of node.marks) {
      if (m.type === 'link' && typeof m.attrs?.href === 'string') out.push(m.attrs.href);
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) collectDocLinks(child, out);
  }
  return out;
}

describe('deterministic property & fuzz tests', () => {
  describe('Doc <-> Markdown <-> plainText round-trip & ReDoS invariants', () => {
    const WORDS = [
      'alpha', 'bravo', 'charlie', 'delta', 'epsilon', 'notes', 'sync', 'vault',
      '台積電', '系統設計', '筆記同步', '咖啡豆', '東京旅行', '2026', 'v3',
    ];
    const PUNCT_WORDS = ['a*b', 'c_d', 'e[f]', 'g|h', 'k\\m', 'x~y'];
    const LINKS = [
      'https://example.com/path/1',
      'https://docs.notesapp.dev/guide?q=abc&v=2',
      'https://www.ptt.cc/bbs/Stock/M.1734700000.A.1A2.html',
    ];

    function genInline(rng: Rng, tokens: string[], links: string[]): JSONNode[] {
      const count = rng.int(1, 5);
      const nodes: JSONNode[] = [];
      for (let i = 0; i < count; i++) {
        if (i > 0) nodes.push({ type: 'text', text: ' ' });
        const mode = rng.int(0, 6);
        if (mode === 0) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          const href = rng.pick(links.length < 3 ? LINKS : LINKS.slice(0, 2));
          links.push(href);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'link', attrs: { href } }] });
        } else if (mode === 1) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'bold' }] });
        } else if (mode === 2) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'italic' }] });
        } else if (mode === 3) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'strike' }] });
        } else if (mode === 4) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'hidden' }] });
        } else if (mode === 5) {
          const w = rng.pick(WORDS);
          tokens.push(w);
          nodes.push({ type: 'text', text: w, marks: [{ type: 'code' }] });
        } else {
          const w = rng.bool(0.75) ? rng.pick(WORDS) : rng.pick(PUNCT_WORDS);
          if (WORDS.includes(w)) tokens.push(w);
          nodes.push({ type: 'text', text: w });
        }
      }
      return nodes;
    }

    function genDoc(rng: Rng): { doc: JSONNode; tokens: string[]; links: string[] } {
      const tokens: string[] = [];
      const links: string[] = [];
      const blockCount = rng.int(1, 6);
      const content: JSONNode[] = [];

      for (let i = 0; i < blockCount; i++) {
        const kind = rng.int(0, 6);
        if (kind === 0) {
          content.push({
            type: 'heading',
            attrs: { level: rng.int(1, 3) },
            content: genInline(rng, tokens, links),
          });
        } else if (kind === 1) {
          const p = genInline(rng, tokens, links);
          if (rng.bool(0.35)) {
            p.push({ type: 'hardBreak' }, ...genInline(rng, tokens, links));
          }
          content.push({ type: 'paragraph', content: p });
        } else if (kind === 2) {
          const n = rng.int(1, 3);
          content.push({
            type: 'bulletList',
            content: Array.from({ length: n }, () => ({
              type: 'listItem',
              content: [{ type: 'paragraph', content: genInline(rng, tokens, links) }],
            })),
          });
        } else if (kind === 3) {
          const n = rng.int(1, 3);
          content.push({
            type: 'orderedList',
            attrs: { start: rng.int(1, 3) },
            content: Array.from({ length: n }, () => ({
              type: 'listItem',
              content: [{ type: 'paragraph', content: genInline(rng, tokens, links) }],
            })),
          });
        } else if (kind === 4) {
          const n = rng.int(1, 3);
          content.push({
            type: 'taskList',
            content: Array.from({ length: n }, () => ({
              type: 'taskItem',
              attrs: { checked: rng.bool() },
              content: [{ type: 'paragraph', content: genInline(rng, tokens, links) }],
            })),
          });
        } else if (kind === 5) {
          content.push({
            type: 'blockquote',
            content: [{ type: 'paragraph', content: genInline(rng, tokens, links) }],
          });
        } else {
          const w = rng.pick(WORDS);
          tokens.push(w);
          content.push({
            type: 'codeBlock',
            attrs: { language: rng.bool() ? 'ts' : null },
            content: [{ type: 'text', text: `const v = "${w}";` }],
          });
        }
      }
      return { doc: { type: 'doc', content }, tokens, links };
    }

    it('preserves text tokens, links, and idempotent Markdown across 120 seeded random docs', () => {
      const rng = createRng(0x5eed1234);
      const resolveTitle = (_id: string, fallback: string) => fallback;

      for (let i = 0; i < 120; i++) {
        const { doc, tokens, links } = genDoc(rng);
        const md1 = toMarkdown(doc, resolveTitle);
        const plain1 = toPlainText(doc, resolveTitle);
        const rawPlain1 = plainText(doc);

        const rtDoc = fromMarkdown(md1);
        const md2 = toMarkdown(rtDoc, resolveTitle);
        const rtPlain = plainText(rtDoc);
        const rtLinks = collectDocLinks(rtDoc);

        for (const tok of tokens) {
          expect(plain1, `iter ${i}: toPlainText missing ${tok}`).toContain(tok);
          expect(rawPlain1, `iter ${i}: plainText missing ${tok}`).toContain(tok);
          expect(rtPlain, `iter ${i}: round-trip plainText missing ${tok}`).toContain(tok);
        }
        for (const href of links) {
          expect(rtLinks, `iter ${i}: lost link ${href}`).toContain(href);
        }
        const rtDoc2 = fromMarkdown(md2);
        expect(toMarkdown(rtDoc2, resolveTitle), `iter ${i}: second round-trip not idempotent`).toBe(md2);
      }
    });

    it('resists adversarial ReDoS inputs and never emits unsafe link marks from Markdown', () => {
      const resolveTitle = (_id: string, fallback: string) => fallback;
      const adversarial = [
        '**'.repeat(4_000),
        '__'.repeat(4_000),
        '~~'.repeat(4_000),
        '||'.repeat(4_000),
        '`'.repeat(6_000),
        '\\'.repeat(6_000),
        '[['.repeat(2_000) + 'unclosed',
        '[a](https://example.com/'.repeat(1_000),
        '- '.repeat(300) + 'item',
        '> '.repeat(250) + 'deep quote',
        `${'*a '.repeat(2_000)}*`,
        `${'_a_'.repeat(2_000)}_`,
        '```\n' + 'x'.repeat(20_000),
        '[xss](javascript:alert(1)) [vb](vbscript:msgbox(1)) [data](data:text/html,<script>alert(1)</script>)',
      ];

      // Generous 5s ceiling catches catastrophic backtracking without flaking on loaded CI runners.
      const start = performance.now();
      for (const sample of adversarial) {
        const doc = fromMarkdown(sample);
        expect(doc.type).toBe('doc');
        for (const href of collectDocLinks(doc)) {
          assertSafeHttpUrl(href, 'fromMarkdown hostile link');
        }
        const md = toMarkdown(doc, resolveTitle);
        // Never emit an unescaped Markdown link with an unsafe scheme (escaped literal `\[xss](javascript:...)` is inert text).
        expect(md).not.toMatch(/(?<!\\)\[[^\]\n]*\]\(\s*(?:javascript|vbscript|data):/i);
        expect(typeof toPlainText(doc, resolveTitle)).toBe('string');
      }
      expect(performance.now() - start).toBeLessThan(5_000);
    });
  });

  describe('multi-device sync conflict convergence fuzzing', () => {
    interface SimDevice {
      name: string;
      store: MemoryStore;
      repo: CardRepository;
      engine: SyncEngine;
      transport: SyncTransport & { online: boolean };
    }

    async function setupCluster(seed: number) {
      let clock = 10_000 + seed * 1_000;
      let idSeq = 0;
      const db = createTestDb();
      const app = createApp({
        verifyGoogle: async (c) => ({ sub: c, email: `${c}@fuzz.test`, name: c }),
        now: () => clock,
      });
      const env = { DB: db, GOOGLE_CLIENT_ID: 'fuzz-client' };
      const res = await app.request(
        '/api/auth/google',
        { method: 'POST', body: JSON.stringify({ credential: `fuzz-${seed}` }) },
        env,
      );
      expect(res.ok).toBe(true);
      const info = (await res.json()) as SessionInfo;
      const cookie = res.headers.get('set-cookie')!.split(';')[0];

      const assertOk = async (r: Response, op: string) => {
        if (r.status === 401) throw new SyncAuthExpired();
        if (!r.ok) throw new Error(`${op} failed with HTTP ${r.status}: ${await r.text()}`);
        return r.json();
      };

      const makeTransport = (): SyncTransport & { online: boolean } => {
        const t = {
          online: true,
          async push(records: never[]) {
            if (!t.online) throw new SyncOffline();
            const r = await app.request(
              '/api/sync/push',
              { method: 'POST', headers: { cookie }, body: JSON.stringify({ records }) },
              env,
            );
            return ((await assertOk(r, 'push')) as { results: PushResult[] }).results;
          },
          async pull(since: number) {
            if (!t.online) throw new SyncOffline();
            const r = await app.request(`/api/sync/pull?since=${since}`, { headers: { cookie } }, env);
            return (await assertOk(r, 'pull')) as PullResponse;
          },
          async vaults() {
            if (!t.online) throw new SyncOffline();
            const r = await app.request('/api/me', { headers: { cookie } }, env);
            return ((await assertOk(r, 'me')) as SessionInfo).vaults;
          },
          async shared() {
            if (!t.online) throw new SyncOffline();
            const r = await app.request('/api/shared', { headers: { cookie } }, env);
            return (await assertOk(r, 'shared')) as SharedResponse;
          },
        };
        return t;
      };

      const makeDevice = async (name: string): Promise<SimDevice> => {
        const store = new MemoryStore();
        await store.putVaults(info.vaults);
        const transport = makeTransport();
        const repo = new CardRepository(
          store,
          jsonCodec,
          () => (clock += 5),
          () => `${name}-${++idSeq}`,
        );
        await repo.init();
        const engine = new SyncEngine(repo, transport, 0, () => clock);
        return { name, store, repo, engine, transport };
      };

      const devices = await Promise.all([makeDevice('phone'), makeDevice('mac'), makeDevice('tablet')]);
      return { devices, vaults: info.vaults, advanceClock: (delta: number) => (clock += delta) };
    }

    async function snapshotDevice(d: SimDevice) {
      const records = await d.store.listCards();
      const decoded = await Promise.all(records.map((r) => d.repo.decode(r)));
      return decoded
        .map((c) => ({
          id: c.id,
          vaultId: c.vaultId,
          deleted: c.deleted,
          seq: c.seq,
          title: c.title,
          text: plainText(c.content),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }

    it('converges identically across 3 devices under randomized offline edits, moves, deletes, and conflicts', async () => {
      for (const seed of [101, 202, 303]) {
        const rng = createRng(seed);
        const { devices, vaults, advanceClock } = await setupCluster(seed);
        const vaultIds = vaults.map((v: Vault) => v.id);
        expect(vaultIds.length).toBeGreaterThanOrEqual(2);

        const trackedIds: string[] = [];
        for (let i = 0; i < 3; i++) {
          const c = await devices[0].repo.createNote({
            vaultId: vaultIds[i % vaultIds.length],
            title: `Seed-${seed}-${i}`,
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `init-${i}` }] }] },
          });
          trackedIds.push(c.id);
        }
        for (const d of devices) await d.engine.sync();

        let forcedConflicts = 0;
        const triggerConflict = async (stepLabel: string, d1: SimDevice, d2: SimDevice): Promise<boolean> => {
          const cards1 = await d1.store.listCards();
          const cards2 = await d2.store.listCards();
          const byId2 = new Map(cards2.map((r) => [r.id, r]));
          const liveShared = cards1.filter((r) => {
            const other = byId2.get(r.id);
            return other && !r.deleted && !other.deleted && r.seq > 0 && other.seq === r.seq;
          });
          if (!liveShared.length) return false;
          const target = rng.pick(liveShared);
          const m1 = `CONFLICT-${seed}-${stepLabel}-${d1.name}`;
          const m2 = `CONFLICT-${seed}-${stepLabel}-${d2.name}`;
          await d1.repo.update(target.id, {
            title: `Edit ${m1}`,
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: m1 }] }] },
          });
          advanceClock(rng.int(1, 10));
          await d2.repo.update(target.id, {
            title: `Edit ${m2}`,
            content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: m2 }] }] },
          });
          d1.transport.online = true;
          d2.transport.online = true;
          await d1.engine.sync();
          await d2.engine.sync();
          await d1.engine.sync();
          const postText = (await snapshotDevice(d1)).map((c) => `${c.title}\n${c.text}`).join('\n');
          expect(postText, `seed ${seed} ${stepLabel}: lost ${m1}`).toContain(m1);
          expect(postText, `seed ${seed} ${stepLabel}: lost ${m2}`).toContain(m2);
          forcedConflicts++;
          return true;
        };

        // Guarantee at least one deterministic 2-device conflict at the start of every seed.
        expect(await triggerConflict('initial', devices[0], devices[1])).toBe(true);

        for (let step = 0; step < 30; step++) {
          advanceClock(rng.int(1, 25));
          const action = rng.int(0, 9);

          if (action === 0) {
            const [d1, d2] = rng.bool() ? [devices[0], devices[1]] : [devices[1], devices[2]];
            await triggerConflict(String(step), d1, d2);
          } else if (action <= 2) {
            const d = rng.pick(devices);
            const c = await d.repo.createNote({
              vaultId: rng.pick(vaultIds),
              title: `New-${seed}-${step}`,
              content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `body-${step}` }] }] },
            });
            trackedIds.push(c.id);
          } else if (action <= 5) {
            const d = rng.pick(devices);
            const localCards = await d.store.listCards();
            if (localCards.length) {
              const target = rng.pick(localCards);
              if (!target.deleted) {
                const tag = `edit-${seed}-${step}`;
                await d.repo.update(target.id, {
                  title: `Title ${tag}`,
                  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: tag }] }] },
                });
              }
            }
          } else if (action === 6) {
            const d = rng.pick(devices);
            const localCards = await d.store.listCards();
            if (localCards.length) {
              const target = rng.pick(localCards);
              const nextVault = rng.pick(vaultIds);
              if (target.vault_id !== nextVault) {
                await d.repo.moveToVault(target.id, nextVault);
              }
            }
          } else if (action === 7) {
            const d = rng.pick(devices);
            const localCards = await d.store.listCards();
            if (localCards.length) {
              const target = rng.pick(localCards);
              await d.repo.setDeleted(target.id, !target.deleted);
            }
          } else if (action === 8) {
            const d = rng.pick(devices);
            d.transport.online = false;
            await d.engine.sync();
            expect(d.engine.getStatus().state).toBe('offline');
            d.transport.online = true;
          } else {
            const d = rng.pick(devices);
            d.transport.online = true;
            await d.engine.sync();
          }
        }

        // Bring every device online and run two convergence rounds so conflict copies push and propagate everywhere.
        for (let round = 0; round < 2; round++) {
          for (const d of devices) {
            d.transport.online = true;
            await d.engine.sync();
          }
        }

        for (const d of devices) {
          expect(d.engine.getStatus(), `seed ${seed} ${d.name} status`).toMatchObject({ state: 'idle', pending: 0 });
        }

        const snaps = await Promise.all(devices.map(snapshotDevice));
        expect(snaps[1], `seed ${seed}: mac diverged from phone`).toEqual(snaps[0]);
        expect(snaps[2], `seed ${seed}: tablet diverged from phone`).toEqual(snaps[0]);
        expect(forcedConflicts, `seed ${seed}: expected >=1 forced conflict`).toBeGreaterThan(0);
        expect(
          snaps[0].some((c) => c.title.includes('(conflict copy)')),
          `seed ${seed}: expected preserved (conflict copy) card after concurrent edits`,
        ).toBe(true);
      }
    });
  });

  describe('untrusted HTML, RSS, Atom, JSON Feed, PTT, Dcard & ANSI parser fuzzing', () => {
    const HOSTILE_URLS = [
      'javascript:alert(1)',
      'JaVaScRiPt:void(0)',
      '  \tjavascript:alert(document.cookie)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'file:///etc/passwd',
      'http://127.0.0.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/secret',
      'https://user:pass@www.ptt.cc/bbs/Stock/M.1734700000.A.1A2.html',
      'https://evil.com/x.svg',
      'https://example.com/ok/image.jpg',
      'https://lurl.cc/AbC123',
      'https://lurl.cc/login',
      'https://www.dcard.tw/f/stock/p/256789012',
    ];

    const FRAGMENTS = [
      '<script>__XSS_SCRIPT_PAYLOAD__</script>',
      '<style>.__XSS_STYLE_PAYLOAD__{display:none}</style>',
      '<iframe src="javascript:alert(1)"></iframe>',
      '<svg onload="alert(1)"><script>x</script></svg>',
      '<img src="javascript:alert(1)" onerror="alert(2)">',
      '<a href="data:text/html;base64,PHNjcmlwdD4=">click</a>',
      '<a href="https://example.com/safe?a=1&amp;b=2">safe</a>',
      '<span class="f3 b4 hl">',
      '</span>',
      '<div class="richcontent"><div class="inner">ignored</div></div>',
      '<!-- unclosed comment',
      '<!-- closed -->',
      '<![CDATA[<b>raw &amp; text</b>]]>',
      '&amp;lt;script&amp;gt; &#x110000; &#9999999999; \u0000',
      '\u001b[1;33mANSI\u001b[38;2;255;0;0m\u001b[2J\u001b[m',
      '\u001b[999;1;3',
      ': 引言內容 https://example.com/q\n',
      '中文測試段落超過很多字的內容測試換行處理與連結 https://lurl.cc/Test01。\n',
      '😀'.repeat(10),
    ];

    function randomMarkup(rng: Rng, parts = 18): string {
      let out = '';
      for (let i = 0; i < parts; i++) {
        out += rng.bool(0.75) ? rng.pick(FRAGMENTS) : rng.pick(HOSTILE_URLS);
        if (rng.bool(0.3)) out += '\n';
      }
      return out;
    }

    it('never throws, hangs, pollutes prototypes, or emits unsafe URLs across 100 seeded hostile inputs', () => {
      const rng = createRng(0xbadc0de);

      for (let i = 0; i < 100; i++) {
        const junk = randomMarkup(rng, rng.int(8, 28));
        const hostileUrl = rng.pick(HOSTILE_URLS);

        // 1. URL sanitizers enforce strict protocol, credential, SSRF, and SVG constraints.
        assertSafeHttpUrl(cleanHttpUrl(hostileUrl), `cleanHttpUrl[${i}]`, { publicOnly: true });
        assertSafeHttpUrl(safeHttpHref(hostileUrl), `safeHttpHref[${i}]`);
        assertSafeHttpUrl(sanitizeDcardAvatarUrl(hostileUrl), `sanitizeDcardAvatarUrl[${i}]`, {
          httpsOnly: true,
          publicOnly: true,
          noSvg: true,
        });
        assertSafeHttpUrl(parseShortMediaLink(hostileUrl)?.canonicalUrl, `parseShortMediaLink[${i}]`, {
          httpsOnly: true,
          publicOnly: true,
        });
        assertSafeHttpUrl(parseDcardPostUrl(hostileUrl)?.canonicalUrl, `parseDcardPostUrl[${i}]`, {
          httpsOnly: true,
          publicOnly: true,
        });
        assertSafeHttpUrl(parsePttBoardUrl(hostileUrl)?.canonicalUrl, `parsePttBoardUrl[${i}]`, {
          httpsOnly: true,
          publicOnly: true,
        });
        assertSafeHttpUrl(parsePttArticleUrl(hostileUrl)?.canonicalUrl, `parsePttArticleUrl[${i}]`, {
          httpsOnly: true,
          publicOnly: true,
        });

        // 2. HTML image extractor & feed auto-discovery.
        for (const img of extractImagesFromHtml(junk, 'https://example.com/post')) {
          assertSafeHttpUrl(img, `extractImagesFromHtml[${i}]`, { publicOnly: true });
        }
        const htmlPage = `<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="${hostileUrl}" title="T">${junk}</head><body>${junk}</body></html>`;
        for (const link of discoverFeedLinks(htmlPage, 'https://example.com/')) {
          assertSafeHttpUrl(link.url, `discoverFeedLinks[${i}]`, { publicOnly: true });
        }

        // 3. RSS 2.0 / Atom 1.0 / JSON Feed 1.x parser fuzzing.
        const rss = `<rss version="2.0"><channel><title>${junk}</title><link>${hostileUrl}</link><item><title>Item ${i}</title><link>${hostileUrl}</link><description><![CDATA[${junk}]]></description><enclosure url="${hostileUrl}" type="image/jpeg"/></item></channel></rss>`;
        const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><id>e-${i}</id><title>E ${i}</title><link href="${hostileUrl}"/><content type="html">${junk}</content></entry></feed>`;
        const jsonFeed = JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          home_page_url: hostileUrl,
          items: [{ id: `j-${i}`, url: hostileUrl, title: `J ${i}`, content_html: junk, image: hostileUrl }],
        });
        for (const feedText of [rss, atom, jsonFeed, junk]) {
          const parsed = parseFeedDocument(feedText, 'https://example.com/feed.xml', 1_766_000_000_000);
          if (!parsed) continue;
          assertSafeHttpUrl(parsed.homeUrl, `feed.homeUrl[${i}]`, { publicOnly: true });
          for (const item of parsed.items) {
            assertSafeHttpUrl(item.url, `feed.item.url[${i}]`, { publicOnly: true });
            expect(item.markdown).not.toMatch(/\]\(\s*(?:javascript|vbscript|data):/i);
            for (const img of item.images) assertSafeHttpUrl(img, `feed.item.img[${i}]`, { publicOnly: true });
          }
        }

        // 4. PTT board index, article HTML, styled body doc, comment media, ANSI & reflow fuzzing.
        const pttIndexHtml = `<div class="r-ent"><div class="nrec">${rng.pick(['爆', 'XX', 'X3', '42', junk])}</div><div class="title"><a href="${hostileUrl}">Post ${i}</a></div></div><div class="r-list-sep"></div>${junk}`;
        for (const entry of parsePttBoardIndex(pttIndexHtml, 'Stock', 1_766_000_000_000).entries) {
          assertSafeHttpUrl(entry.url, `pttBoard[${i}]`, { httpsOnly: true, publicOnly: true });
        }

        const pttArtHtml = `<div id="main-content"><div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">T ${i}</span></div>${junk}<div class="push"><span class="push-tag">推</span><span class="push-userid">u${i}</span><span class="push-content">: ${hostileUrl} ${junk}</span><span class="push-ipdatetime">12/20 12:00</span></div></div>`;
        const art = parsePttArticleHtml(
          pttArtHtml,
          'https://www.ptt.cc/bbs/Stock/M.1734700000.A.1A2.html',
          1_766_000_000_000,
        );
        if (art) {
          assertSafeHttpUrl(art.url, `pttArt.url[${i}]`, { httpsOnly: true, publicOnly: true });
          expect(art.markdown).not.toMatch(/\]\(\s*(?:javascript|vbscript|data):/i);
          for (const img of art.images) assertSafeHttpUrl(img, `pttArt.img[${i}]`, { publicOnly: true });
          for (const href of collectDocLinks(art.contentDoc)) assertSafeHttpUrl(href, `pttArt.docLink[${i}]`, { publicOnly: true });
          const reflowed = reflowPttDoc(art.contentDoc);
          for (const href of collectDocLinks(reflowed)) assertSafeHttpUrl(href, `pttArt.reflowLink[${i}]`, { publicOnly: true });
        }

        const bodyDoc = parsePttBodyHtmlToDoc(junk);
        for (const href of collectDocLinks(bodyDoc.doc)) assertSafeHttpUrl(href, `pttBodyDoc[${i}]`, { publicOnly: true });
        const bodyText = plainText(bodyDoc.doc);
        expect(bodyText).not.toContain('__XSS_SCRIPT_PAYLOAD__');
        expect(bodyText).not.toContain('__XSS_STYLE_PAYLOAD__');

        const commentMedia = extractPttCommentMedia(`${hostileUrl} ${junk}`);
        for (const img of commentMedia.images) assertSafeHttpUrl(img, `pttCommentMedia.img[${i}]`, { publicOnly: true });
        for (const yt of commentMedia.youtube) assertSafeHttpUrl(yt.url, `pttCommentMedia.yt[${i}]`, { httpsOnly: true });

        const ansi = parsePttAnsiText(junk);
        expect(ansi.markdown.includes('\u001b')).toBe(false);
        for (const href of collectDocLinks(ansi.doc)) assertSafeHttpUrl(href, `pttAnsi[${i}]`);
        const ansiLines = ansi.markdown.split('\n');
        const reflowedLines = reflowPttPlainLines(ansiLines);
        expect(reflowedLines.length).toBeLessThanOrEqual(ansiLines.length);

        // 5. Dcard comments & quoted posts fuzzing using real JSON.parse prototype-pollution payloads.
        const rawCommentPayload = JSON.parse(
          JSON.stringify({
            floor: rng.int(-5, 200),
            author: rng.bool() ? '[object Object]' : `U_${junk.slice(0, 30)}`,
            content: `${junk.slice(0, 500)} ${hostileUrl}`,
            avatar: hostileUrl,
            gender: rng.pick(['M', 'F', 'D', 'X', null]),
            subComments: [{ subFloor: 1, author: 'sub', content: junk.slice(0, 500), avatar: hostileUrl }],
          }).replace('{', '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},'),
        ) as unknown;
        const comments = sanitizeDcardComments([rawCommentPayload]);
        expect(comments.length).toBeLessThanOrEqual(MAX_DCARD_COMMENTS);
        for (const cm of comments) {
          expect(cm.content.length).toBeLessThanOrEqual(420);
          // Never leave a dangling UTF-16 high surrogate at the end of a truncated comment.
          if (cm.content.length > 0) {
            const lastCode = cm.content.charCodeAt(cm.content.length - 1);
            expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
          }
          assertSafeHttpUrl(cm.avatar, `dcardComment.avatar[${i}]`, { httpsOnly: true, publicOnly: true, noSvg: true });
          for (const sub of cm.subComments ?? []) {
            assertSafeHttpUrl(sub.avatar, `dcardSub.avatar[${i}]`, { httpsOnly: true, publicOnly: true, noSvg: true });
          }
        }

        const rawQuotedPayload = JSON.parse(
          JSON.stringify({ postId: '256789012', url: hostileUrl, title: junk.slice(0, 120), avatar: hostileUrl }).replace(
            '{',
            '{"__proto__":{"polluted":true},',
          ),
        ) as unknown;
        for (const q of sanitizeDcardQuotedPosts([rawQuotedPayload])) {
          assertSafeHttpUrl(q.url, `dcardQuoted.url[${i}]`, { httpsOnly: true, publicOnly: true });
          assertSafeHttpUrl(q.avatar, `dcardQuoted.avatar[${i}]`, { httpsOnly: true, publicOnly: true, noSvg: true });
        }

        for (const sl of extractShortMediaLinksFromDocs([bodyDoc.doc], 12, [hostileUrl, junk])) {
          assertSafeHttpUrl(sl.canonicalUrl, `shortMedia[${i}]`, { httpsOnly: true, publicOnly: true });
        }
      }

      // Verify zero prototype pollution across all fuzz iterations.
      expect('polluted' in ({} as Record<string, unknown>)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);

      // Deeply nested HTML tags must complete in linear time without stack overflow.
      const deepSpans = `${'<span class="f3">'.repeat(400)}deep${'</span>'.repeat(400)}`;
      const deepDivs = `${'<div class="richcontent">'.repeat(300)}hidden${'</div>'.repeat(300)}visible`;
      expect(plainText(parsePttBodyHtmlToDoc(deepSpans).doc)).toContain('deep');
      expect(plainText(parsePttBodyHtmlToDoc(deepDivs).doc)).toContain('visible');
    });
  });
});
