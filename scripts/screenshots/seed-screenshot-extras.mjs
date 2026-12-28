#!/usr/bin/env node
/**
 * Idempotently seeds cross-platform screenshot-only demo fixtures via the local Wrangler HTTP API:
 *   1. `Taiwan Feeds` Feed Space (PTT ANSI + lurl.cc + comments + a reply on the same story, Dcard topics/gender/comments, sensitive board,
 *      active Like & Save feedback, and Feed algorithm taste profile)
 *   2. One upcoming Entry Reminder + one future Scheduled Message (so the Reminders screen is populated)
 *   3. One Disguised PIN-locked Space (PIN `1234`, disguised as `Reading list`)
 *
 * Kept separate from `scripts/demoData.ts` so existing E2E suites that assert exact baseline Personal vault
 * reminder/vault counts via `npm run demo` stay unaffected, while Web, Android, and Apple screenshot harnesses
 * all render identical rich fixtures through `scripts/screenshots/with-demo-server.sh`.
 */
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DEMO_SESSION_COOKIE = 'session=demo-local-session';
const DEMO_PIN = '1234';
const PBKDF2_ITERATIONS = 300_000;
const MAX_PULL_PAGES = 500;

export function buildDemoFeedPayload(now = Date.now()) {
  const pttComments = [
    { tag: '推', userId: 'archfan', content: '這篇整理太實用，直接收藏！', time: '12/21 18:10' },
    { tag: '推', userId: 'sysdev', content: '感謝回饋，晚點補上 P99 壓測數據', time: '12/21 18:14' },
    { tag: '→', userId: 'clouddev', content: '冷啟動那段我們團隊也遇過類似瓶頸', time: '12/21 18:19' },
    { tag: '噓', userId: 'skeptic99', content: '延遲數字沒附 P99 參考價值有限', time: '12/21 18:22' },
  ];

  const items = [
    {
      externalId: `ptt:Soft_Job:M.${Math.floor(now / 1000)}.A.D01`,
      platform: 'ptt',
      pttBoard: 'Soft_Job',
      author: 'sysdev',
      title: '[心得] 2026 分散式系統與 AI 推論架構筆記',
      text: '\u001b[1;33m重點整理：分散式快取與非同步管線設計\u001b[m\n\u001b[1;32m1. 邊緣節點做短暫快取，大幅降低冷啟動延遲。\u001b[m\n\u001b[1;36m2. 保留完整換行與色碼，閱讀長文更輕鬆。\u001b[m\n實測架構圖與附圖整理：\nhttps://lurl.cc/Demo01',
      url: 'https://www.ptt.cc/bbs/Soft_Job/M.1766009001.A.D01.html',
      publishedAt: now - 15 * 60_000,
      pttPushLabel: '爆',
      pttPushScore: 102,
      pttCommentCount: 128,
      pttComments,
    },
    {
      externalId: `dcard:${now}`,
      platform: 'dcard',
      dcardForum: 'tech_job',
      dcardForumName: '科技業',
      author: '國立臺灣大學',
      dcardAuthorGender: 'M',
      title: '2026 系統架構面試心得與白板整理',
      text: '剛結束幾輪 Senior 系統設計面試，把高頻考題與白板架構圖整理給大家參考（圖片密碼今天日期）：\nhttps://lurl.cc/Demo01\n\n歡迎在留言區交流各家準備方向！',
      url: 'https://www.dcard.tw/f/tech_job/p/262990901',
      publishedAt: now - 5 * 60_000,
      dcardLikeCount: 186,
      dcardCommentCount: 24,
      dcardCollectionCount: 64,
      dcardImpressions: 240000,
      dcardImpressionLabel: '24萬+次曝光',
      dcardTopics: ['系統設計', '面試心得', '科技業'],
      dcardComments: [
        {
          floor: 1,
          author: '國立清華大學',
          gender: 'F',
          isPinned: true,
          isPopular: true,
          likeCount: 42,
          content: '白板架構圖好清楚！請問分散式鎖那題有追問容錯嗎？',
          createdAt: now - 4 * 60_000,
          subCommentCount: 1,
          subComments: [
            {
              subFloor: 1,
              author: '國立臺灣大學',
              gender: 'M',
              isHost: true,
              likeCount: 15,
              content: '有喔！面試官追問了 Fencing Token 跟 lease expiry 情境。',
              createdAt: now - 3 * 60_000,
            },
          ],
        },
        {
          floor: 2,
          author: '@techmentor',
          gender: 'M',
          likeCount: 18,
          content: '這份整理比坊間講義紮實很多，推一個！',
          createdAt: now - 2 * 60_000,
        },
      ],
    },
    {
      externalId: `dcard:sens:${now}`,
      platform: 'dcard',
      dcardForum: 'relationship',
      dcardForumName: '感情',
      author: '匿名',
      dcardAuthorGender: 'F',
      title: '匿名感情分享（預設隱藏）',
      text: '此貼文來自標記為敏感的看板，預設不會出現在精選與側邊欄。',
      url: 'https://www.dcard.tw/f/relationship/p/262990902',
      publishedAt: now - 2 * 60_000,
      dcardLikeCount: 92,
      dcardCommentCount: 18,
    },
    // A reply to the first post, so the two show as one story in For You.
    {
      externalId: `ptt:Soft_Job:M.${Math.floor(now / 1000)}.A.D02`,
      platform: 'ptt',
      pttBoard: 'Soft_Job',
      author: 'clouddev',
      title: 'Re: [心得] 2026 分散式系統與 AI 推論架構筆記',
      text: '補充我們團隊的做法：把模型權重放在共享快取，冷啟動從 9 秒降到 2 秒左右。',
      url: 'https://www.ptt.cc/bbs/Soft_Job/M.1766009002.A.D02.html',
      publishedAt: now - 10 * 60_000,
      pttPushLabel: '12',
      pttPushScore: 12,
      pttCommentCount: 19,
    },
  ];

  const taste = {
    interestPrompt:
      'More deep engineering breakdowns, distributed systems, and Taiwan tech discussions; less clickbait and promos',
    serendipity: 0.2,
    sourceWeights: { 'ptt:soft_job': 1, 'dcard:tech_job': 1 },
    labelWeights: { 系統設計: 1 },
    kindWeights: { 'deep-dive': 1 },
    autoDigest: true,
    autoDigestSources: ['ptt:soft_job'],
    autoSummarizePosts: true,
    autoSummarizePostSources: ['ptt:soft_job', 'dcard:tech_job'],
    autoSummarizeComments: true,
    autoSummarizeSources: ['dcard:tech_job'],
    morningBriefingHour: null,
    morningBriefingPush: false,
  };

  return { pttComments, items, taste };
}

function hashPinSync(pin) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(Buffer.from(pin, 'utf8'), salt, PBKDF2_ITERATIONS, 32, 'sha256');
  return {
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
    iterations: PBKDF2_ITERATIONS,
  };
}

async function apiJson(apiBase, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      cookie: DEMO_SESSION_COOKIE,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
}

/** Scans `/api/sync/pull` once to find existing feed cards and reminder candidate cards. */
async function scanDemoCards(apiBase, { feedVaultId, quickVaultId, personalVaultId }) {
  let pttCardId = null;
  let dcardCardId = null;
  let quickCandidate = null;
  let personalCandidate = null;
  let since = 0;

  for (let pageIdx = 0; pageIdx < MAX_PULL_PAGES; pageIdx++) {
    const pull = await apiJson(apiBase, `/sync/pull?since=${since}`);
    const records = Array.isArray(pull?.records) ? pull.records : [];
    for (const r of records) {
      if (r.deleted || typeof r.payload !== 'string' || r.payload.startsWith('e1:')) continue;
      let parsed;
      try {
        parsed = JSON.parse(r.payload);
      } catch {
        continue;
      }
      if (feedVaultId && r.vault_id === feedVaultId) {
        if (parsed.feed?.platform === 'ptt' && !pttCardId && !parsed.title?.startsWith('Re:')) pttCardId = r.id;
        if (parsed.feed?.platform === 'dcard' && parsed.feed?.dcardForum === 'tech_job' && !dcardCardId) dcardCardId = r.id;
      }
      const isPlainNoteOrTodo =
        (parsed.type === 'note' || parsed.type === 'todo') &&
        !parsed.archived &&
        !parsed.template &&
        !parsed.viewOnce &&
        !(typeof parsed.expiresAt === 'number' && parsed.expiresAt > 0);
      if (isPlainNoteOrTodo) {
        if (!quickCandidate && quickVaultId && r.vault_id === quickVaultId) quickCandidate = r;
        if (!personalCandidate && personalVaultId && r.vault_id === personalVaultId) personalCandidate = r;
      }
    }
    const haveFeed = !feedVaultId || (pttCardId && dcardCardId);
    const haveReminderCandidate = Boolean(quickCandidate);
    if (haveFeed && haveReminderCandidate) break;
    if (!pull?.more || typeof pull.next !== 'number' || pull.next <= since) break;
    since = pull.next;
  }

  return { pttCardId, dcardCardId, quickCandidate, personalCandidate };
}

export async function seedScreenshotExtras({
  apiBase = `http://127.0.0.1:${process.env.NOTES_API_PORT || '8788'}/api`,
} = {}) {
  const me = await apiJson(apiBase, '/me');
  const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
  const summary = {
    feedVaultId: null,
    seededFeed: false,
    seededReminder: false,
    seededScheduled: false,
    seededDisguised: false,
  };

  const quickVault = vaults.find((v) => v.name === 'Quick notes' && v.lock !== 'pin') ?? null;
  const personalVault = vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ?? null;
  const targetVault = quickVault ?? personalVault;
  const existingFeed = vaults.find((v) => v.name === 'Taiwan Feeds' && v.chat?.feed?.enabled) ?? null;

  const remindersState = await apiJson(apiBase, '/entry-reminders');
  const existingReminders = Array.isArray(remindersState?.reminders) ? remindersState.reminders : [];
  const existingScheduled = Array.isArray(remindersState?.scheduled) ? remindersState.scheduled : [];

  const needScan = Boolean(existingFeed) || (existingReminders.length === 0 && Boolean(targetVault));
  const scanned = needScan
    ? await scanDemoCards(apiBase, {
        feedVaultId: existingFeed?.id ?? null,
        quickVaultId: targetVault?.id ?? null,
        personalVaultId: personalVault?.id ?? null,
      })
    : { pttCardId: null, dcardCardId: null, quickCandidate: null, personalCandidate: null };

  // 1. Seed `Taiwan Feeds` Feed Space + PTT/Dcard posts + Like/Save + taste profile.
  // Recovers cleanly if a prior retry created the vault before failing mid-seed.
  let feedVaultId = existingFeed?.id ?? null;
  let dcardCardId = scanned.dcardCardId;
  const { items, taste } = buildDemoFeedPayload(Date.now());
  if (!feedVaultId) {
    const feedVault = await apiJson(apiBase, '/vaults', {
      method: 'POST',
      body: {
        name: 'Taiwan Feeds',
        chat: {
          feed: {
            enabled: true,
            defaultMode: 'for-you',
            retentionDays: 14,
            dcardBoards: ['tech_job', 'relationship'],
            sensitiveSources: ['dcard:relationship'],
          },
        },
      },
    });
    feedVaultId = feedVault.id;
  }
  summary.feedVaultId = feedVaultId;

  if (!scanned.pttCardId || !dcardCardId) {
    const bridge = await apiJson(apiBase, `/vaults/${encodeURIComponent(feedVaultId)}/feeds`, {
      method: 'POST',
      body: { kind: 'push', platform: 'ptt', title: 'PTT & Dcard Demo Bridge' },
    });
    const pushed = await apiJson(apiBase, '/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: { items },
    });
    dcardCardId = pushed?.cardIds?.[1] ?? dcardCardId;
    summary.seededFeed = true;
  }
  // Always ensure Like/Save feedback and taste profile are applied idempotently (even after partial retries).
  if (dcardCardId) {
    await apiJson(apiBase, '/feeds/feedback', {
      method: 'POST',
      body: { cardId: dcardCardId, signal: 'vote_up' },
    });
    await apiJson(apiBase, '/feeds/feedback', {
      method: 'POST',
      body: { cardId: dcardCardId, signal: 'save' },
    });
  }
  await apiJson(apiBase, '/feeds/taste', {
    method: 'PUT',
    body: taste,
  });

  // 2. Seed 1 upcoming Entry Reminder and 1 future Scheduled Message (in Quick notes / Personal).
  if (existingReminders.length === 0 && targetVault) {
    const candidate = scanned.quickCandidate ?? scanned.personalCandidate;
    if (candidate) {
      await apiJson(apiBase, '/entry-reminders', {
        method: 'POST',
        body: {
          cardId: candidate.id,
          vaultId: candidate.vault_id,
          remindAt: Date.now() + 3 * 3600_000,
          scope: 'me',
          title: 'Follow up on sprint review',
        },
      });
      summary.seededReminder = true;
    }
  }

  if (existingScheduled.length === 0 && targetVault) {
    const now = Date.now();
    const payload = JSON.stringify({
      type: 'note',
      title: 'Weekly team check-in',
      tags: [],
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Share sprint milestones, release notes, and next week priorities.' }],
          },
        ],
      },
      createdAt: now,
    });
    // Let the server assign a fresh UUID so reusing `.wrangler/state` after a past scheduled card fires never hits 409.
    await apiJson(apiBase, '/scheduled-cards', {
      method: 'POST',
      body: {
        vaultId: targetVault.id,
        sendAt: now + 26 * 3600_000,
        payload,
        remind: true,
        remindScope: 'me',
      },
    });
    summary.seededScheduled = true;
  }

  // 3. Seed 1 Disguised PIN-locked Space (PIN `1234`, disguised as `Reading list`) without replacing `Diary`.
  const existingDisguised = vaults.find((v) => v.locked_display?.style === 'disguise');
  if (!existingDisguised) {
    await apiJson(apiBase, '/vaults', {
      method: 'POST',
      body: {
        name: 'Private journal',
        pin: hashPinSync(DEMO_PIN),
        hidden: false,
        locked_display: {
          style: 'disguise',
          name: 'Reading list',
          icon: '📚',
          preview: '3 articles saved',
        },
      },
    });
    summary.seededDisguised = true;
  }

  return summary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seedScreenshotExtras()
    .then((res) => {
      console.log(
        `Screenshot extras ready (feed=${res.seededFeed ? 'seeded' : 'existing'}, reminder=${res.seededReminder ? 'seeded' : 'existing'}, scheduled=${res.seededScheduled ? 'seeded' : 'existing'}, disguised=${res.seededDisguised ? 'seeded' : 'existing'}).`,
      );
    })
    .catch((err) => {
      console.error('Failed to seed screenshot extras:', err);
      process.exit(1);
    });
}
