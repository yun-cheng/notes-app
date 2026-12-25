import { describe, expect, it } from 'vitest';
import {
  allowlistedShortMediaReferer,
  extractShortMediaFromHtml,
  extractUploadDateMmdd,
  isDestructiveShortMediaUrl,
  parsePasswordForm,
  resolveShortMediaLink,
  sanitizeShortMediaPassword,
} from './shortMedia';
import type { WebFetch } from './unfurl';

function htmlRes(html: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(html, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  });
}

describe('shortMedia resolver (synthetic mocked fetch)', () => {
  it('extracts upload date hints and password form fields cleanly', () => {
    const html = `
      <html><body>
        <p>上傳時間：2026-12-21 15:30</p>
        <form action="/unlock" method="POST">
          <input type="hidden" name="csrf" value="tok_123" />
          <input type="password" name="passwd" placeholder="請輸入密碼" />
          <button type="submit">送出</button>
        </form>
      </body></html>
    `;
    expect(extractUploadDateMmdd(html)).toBe('1221');
    expect(parsePasswordForm(html, 'https://lurl.cc/Demo01', 'lurl.cc')).toEqual({
      actionUrl: 'https://lurl.cc/unlock',
      method: 'POST',
      passwordFieldName: 'passwd',
      hiddenFields: { csrf: 'tok_123' },
      hasExplicitForm: true,
      hasExplicitAction: true,
    });
  });

  it('extracts unlocked images while filtering logos, icons, SVG, site chrome, nav/ad links, generic og:image, and tiny tracking pixels', () => {
    const html = `
      <html>
        <head>
          <title>Cat Photo - LURL</title>
          <meta property="og:image" content="https://myppt.cc/images/link-preview.png" />
        </head>
        <body>
          <header><img src="https://myppt.cc/img/top-brand.png" width="300" height="100" /></header>
          <nav><a href="/"><img src="https://myppt.cc/img/home.png" width="200" height="80" /></a></nav>
          <aside><img src="https://myppt.cc/img/sidebar-promo.jpg" width="300" height="250" /></aside>
          <a href="https://myppt.cc/sponsor"><img src="https://myppt.cc/img/partner.jpg" width="400" height="200" /></a>
          <img class="site-logo" src="https://lurl.cc/static/logo.png" />
          <img src="https://lurl.cc/icons/share.svg" />
          <img src="https://lurl.cc/pixel.gif" width="1" height="1" />
          <img alt="MyPPT 短網址" src="https://myppt.cc/misc/card.png" width="400" height="200" />
          <main>
            <img id="main-photo" data-src="https://img.lurl.cc/uploads/demo-cat.jpg" width="800" height="600" />
          </main>
          <footer><img src="https://myppt.cc/img/footer-qr.png" width="160" height="160" /></footer>
        </body>
      </html>
    `;
    expect(extractShortMediaFromHtml(html, 'https://lurl.cc/Demo01')).toEqual({
      images: ['https://img.lurl.cc/uploads/demo-cat.jpg'],
      videos: [],
      hasVideo: false,
      title: 'Cat Photo',
    });

    // Unlocked page containing ONLY site og:image / chrome graphics (no author-uploaded photo) must return empty images!
    const chromeOnlyHtml = `
      <html>
        <head><meta property="og:image" content="https://myppt.cc/og-link-card.png" /></head>
        <body>
          <header><img src="https://myppt.cc/assets/header.png" width="400" height="120" /></header>
          <p>純文字縮網址頁面</p>
        </body>
      </html>
    `;
    expect(extractShortMediaFromHtml(chromeOnlyHtml, 'https://myppt.cc/Text01').images).toEqual([]);

    // Author-uploaded photo wrapped in an extensionless viewer/download link or carrying branded alt text is preserved,
    // and </article> does not falsely terminate <a> stripping.
    const wrappedUploadHtml = `
      <html><body>
        <article><a href="https://myppt.cc/promo"><img src="https://myppt.cc/promo-card.png" width="400" height="200" /></a></article>
        <a href="/download/abc123"><img alt="LURL photo" src="https://img.lurl.cc/uploads/real-upload.jpg" width="900" height="600" /></a>
      </body></html>
    `;
    expect(extractShortMediaFromHtml(wrappedUploadHtml, 'https://lurl.cc/Wrap01').images).toEqual([
      'https://img.lurl.cc/uploads/real-upload.jpg',
    ]);
  });

  it('unlocks a password-protected lurl.cc page automatically using the visible upload date MMDD + session cookie', async () => {
    const calls: { url: string; method: string; cookie: string | null; body: string }[] = [];
    const mockFetch: WebFetch = async (url, init) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === 'string' ? init.body : '';
      calls.push({ url, method: init.method ?? 'GET', cookie: headers.get('cookie'), body });

      if (url === 'https://lurl.cc/Demo01' && (init.method ?? 'GET') === 'GET') {
        return htmlRes(
          `<html>
            <head><meta property="og:image" content="https://lurl.cc/default-share.png" /></head>
            <body>
              <div>上傳日期：2026/12/21</div>
              <form action="/Demo01" method="POST">
                <input type="hidden" name="back_page" value="Demo01" />
                <input type="password" name="password" />
              </form>
            </body>
          </html>`,
          { headers: { 'set-cookie': 'PHPSESSID=sess_abc; Path=/; HttpOnly' } },
        );
      }
      if (url === 'https://lurl.cc/Demo01' && init.method === 'POST') {
        const params = new URLSearchParams(body);
        if (params.get('password') === '1221' && params.get('back_page') === 'Demo01' && headers.get('cookie')?.includes('PHPSESSID=sess_abc')) {
          return htmlRes(
            `<html><head><title>Sunset - LURL</title></head><body><img src="https://img.lurl.cc/p/sunset.webp" /></body></html>`,
          );
        }
        return htmlRes(`<html><body><p>密碼錯誤</p><form method="POST"><input type="password" name="password" /></form></body></html>`);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await resolveShortMediaLink('https://lurl.cc/Demo01', mockFetch, {
      candidatePasswords: ['1220'],
      now: Date.UTC(2026, 11, 20, 18, 0, 0),
    });

    expect(res).toEqual({
      status: 'ok',
      url: 'https://lurl.cc/Demo01',
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/p/sunset.webp'],
      mediaKind: 'image',
      passwordProtected: true,
      unlockedWith: '1221',
      title: 'Sunset',
      uploadDate: '2026-12-21',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].cookie).toContain('PHPSESSID=sess_abc');
  });

  it('unlocks a password-protected myppt.cc page using the client today-date hint (1221) and supports explicit manual password', async () => {
    const mockFetch: WebFetch = async (_url, init) => {
      const body = typeof init.body === 'string' ? init.body : '';
      if ((init.method ?? 'GET') === 'GET') {
        return htmlRes(
          `<html><body><form action="/Demo02" method="POST"><input type="password" name="pasahaics" /></form></body></html>`,
        );
      }
      const pwd = new URLSearchParams(body).get('pasahaics');
      if (pwd === '1221') {
        return htmlRes(`<html><body><img src="https://i.myppt.cc/photo-1221.jpg" /></body></html>`);
      }
      if (pwd === 'custom99') {
        return htmlRes(`<html><body><img src="https://i.myppt.cc/photo-custom.jpg" /></body></html>`);
      }
      return htmlRes(`<html><body><p>密碼錯誤</p><form method="POST"><input type="password" name="pasahaics" /></form></body></html>`);
    };

    // 1. Auto-tries 1221 from candidatePasswords
    const autoUnlocked = await resolveShortMediaLink('https://myppt.cc/Demo02', mockFetch, {
      candidatePasswords: ['1221'],
    });
    expect(autoUnlocked).toMatchObject({
      status: 'ok',
      host: 'myppt.cc',
      images: ['https://i.myppt.cc/photo-1221.jpg'],
      unlockedWith: '1221',
    });

    // 2. When date hints fail, returns password_required with triedPasswords
    const locked = await resolveShortMediaLink('https://myppt.cc/Demo02', mockFetch, {
      candidatePasswords: ['1219', '1220'],
      now: Date.UTC(2026, 11, 20, 4, 0, 0),
    });
    expect(locked).toMatchObject({
      status: 'password_required',
      triedPasswords: ['1219', '1220'],
      wrongPassword: true,
    });

    // 3. Explicit manual password tries ONLY that password and succeeds
    const manualUnlocked = await resolveShortMediaLink('https://myppt.cc/Demo02', mockFetch, {
      password: 'custom99',
      candidatePasswords: ['1219', '1220'],
    });
    expect(manualUnlocked).toMatchObject({
      status: 'ok',
      images: ['https://i.myppt.cc/photo-custom.jpg'],
      unlockedWith: 'custom99',
    });
  });

  it('aborts immediately on Cloudflare/CAPTCHA challenges with zero bypass attempts', async () => {
    let fetchCount = 0;
    const mockFetch: WebFetch = async () => {
      fetchCount++;
      return htmlRes(`<html><head><title>Just a moment...</title></head><body id="challenge-running"></body></html>`, {
        status: 403,
      });
    };

    const res = await resolveShortMediaLink('https://lurl.cc/CfGate', mockFetch, {
      candidatePasswords: ['1221'],
    });
    expect(fetchCount).toBe(1);
    expect(res).toMatchObject({
      status: 'external_only',
      reason: 'challenge',
    });
  });

  it('reports expired links cleanly as Expired and extracts playable videos + rich metadata from unlocked pages', async () => {
    const expiredFetch: WebFetch = async () => htmlRes('<html><body>此連結已失效或已過期</body></html>', { status: 404 });
    expect(await resolveShortMediaLink('https://lurl.cc/Old01', expiredFetch)).toMatchObject({
      status: 'external_only',
      reason: 'expired',
      message: 'Expired',
    });

    const videoFetch: WebFetch = async () =>
      htmlRes(
        `<html>
          <head>
            <title>夜市逛街影片 - LURL</title>
            <meta name="description" content="週五晚上逛夜市實拍紀錄" />
          </head>
          <body>
            <p>上傳時間：2026-12-21 20:15 · 檔案大小：8.5 MB · 有效期限：2026-12-28</p>
            <video controls poster="https://img.lurl.cc/uploads/thumb.jpg">
              <source src="https://cdn.lurl.cc/clip.mp4" type="video/mp4" />
            </video>
          </body>
        </html>`,
      );
    expect(await resolveShortMediaLink('https://lurl.cc/Vid01', videoFetch)).toEqual({
      status: 'ok',
      url: 'https://lurl.cc/Vid01',
      host: 'lurl.cc',
      videos: ['https://cdn.lurl.cc/clip.mp4'],
      poster: 'https://img.lurl.cc/uploads/thumb.jpg',
      mediaKind: 'video',
      title: '夜市逛街影片',
      description: '週五晚上逛夜市實拍紀錄',
      uploadDate: '2026-12-21 20:15',
      fileSize: '8.5 MB',
      expiresText: '2026-12-28',
    });

    // Password-protected video unlocked automatically via date hint returns direct video URLs + metadata!
    const lockedVideoFetch: WebFetch = async (_u, init) => {
      if ((init.method ?? 'GET') === 'GET') {
        return htmlRes(
          `<html>
            <head><title>LURL</title></head>
            <body>
              <div>上傳日期：2026-12-21</div>
              <form action="/VidPwd" method="POST"><input type="password" name="password" /></form>
            </body>
          </html>`,
        );
      }
      const pwd = new URLSearchParams(typeof init.body === 'string' ? init.body : '').get('password');
      if (pwd === '1221') {
        return htmlRes(
          `<html><head><title>開箱短片 - LURL</title></head><body><video src="https://cdn.lurl.cc/unbox.mp4"></video></body></html>`,
        );
      }
      return htmlRes(`<html><body>密碼錯誤<form method="POST"><input type="password" name="password" /></form></body></html>`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/VidPwd', lockedVideoFetch)).toMatchObject({
      status: 'ok',
      videos: ['https://cdn.lurl.cc/unbox.mp4'],
      mediaKind: 'video',
      passwordProtected: true,
      unlockedWith: '1221',
      title: '開箱短片',
      uploadDate: '2026-12-21',
    });

    // Script video URL extraction handles minified single-quoted JS & signed query strings cleanly and ignores HTML comments
    const minifiedScriptVideoHtml = `<html><body>
      <!-- https://evil.example/comment-fake.mp4 -->
      <video id="player"></video>
      <script>initPlayer({poster:'https://img.lurl.cc/a.jpg',src:'https://cdn.lurl.cc/clip.mp4?sig=1&exp=2',autoplay:false});play('https://cdn.lurl.cc/second.webm?tok=xyz');done();</script>
    </body></html>`;
    const extracted = extractShortMediaFromHtml(minifiedScriptVideoHtml, 'https://lurl.cc/MinVid');
    expect(extracted.videos).toEqual([
      'https://cdn.lurl.cc/clip.mp4?sig=1&exp=2',
      'https://cdn.lurl.cc/second.webm?tok=xyz',
    ]);
  });

  it('enforces SSRF defenses: rejects non-allowlisted hosts, off-origin HTML redirects, off-origin form actions, and never leaks cookies off-origin', async () => {
    const neverFetch: WebFetch = async () => {
      throw new Error('Must not fetch rejected URL');
    };
    expect(await resolveShortMediaLink('https://example.com/AbCd1', neverFetch)).toBeNull();
    expect(await resolveShortMediaLink('http://127.0.0.1/AbCd1', neverFetch)).toBeNull();

    // Off-origin HTML redirect must be blocked
    const evilRedirectFetch: WebFetch = async (url) => {
      if (url === 'https://lurl.cc/Redir1') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
      }
      throw new Error(`Should never follow off-origin HTML redirect to ${url}`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/Redir1', evilRedirectFetch)).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });

    // Off-origin form action must be ignored by parsePasswordForm
    const evilFormHtml = `<form action="https://evil.example/phish" method="POST"><input type="password" name="pwd" /></form>`;
    expect(parsePasswordForm(evilFormHtml, 'https://lurl.cc/Demo01', 'lurl.cc')).toBeNull();

    // Direct raster image redirect to external CDN must NEVER receive session cookies
    let cdnCookie: string | null = 'unset';
    const cdnRedirectFetch: WebFetch = async (url, init) => {
      if (url === 'https://lurl.cc/Direct1') {
        return new Response(null, {
          status: 302,
          headers: {
            'set-cookie': 'secret=123',
            location: 'https://cdn.example.org/final-photo.jpg',
          },
        });
      }
      cdnCookie = new Headers(init.headers).get('cookie');
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    };
    const directRes = await resolveShortMediaLink('https://lurl.cc/Direct1', cdnRedirectFetch);
    expect(directRes).toMatchObject({
      status: 'ok',
      images: ['https://cdn.example.org/final-photo.jpg'],
    });
    expect(cdnCookie).toBeNull();

    // Allowlisted Referer helper only matches HTTPS lurl.cc / myppt.cc
    expect(allowlistedShortMediaReferer('https://img.lurl.cc/a.jpg')).toBe('https://lurl.cc/');
    expect(allowlistedShortMediaReferer('https://i.myppt.cc/b.png')).toBe('https://myppt.cc/');
    expect(allowlistedShortMediaReferer('http://img.lurl.cc/a.jpg')).toBeNull();
    expect(allowlistedShortMediaReferer('https://evil.example/c.jpg')).toBeNull();
  });

  it('blocks 307/308 off-origin POST password leaks, off-origin HTML disguised as .jpg, HTTPS→HTTP downgrades, false-positive login/readonly inputs, and 500/429 responses', async () => {
    // 1. 307 off-origin redirect on password POST must NEVER forward the POST body
    let leakedPost = false;
    const post307Fetch: WebFetch = async (url, init) => {
      if (url === 'https://lurl.cc/Leak307' && (init.method ?? 'GET') === 'GET') {
        return htmlRes(`<form action="/Leak307" method="POST"><input type="password" name="password" /></form>`);
      }
      if (url === 'https://lurl.cc/Leak307' && init.method === 'POST') {
        return new Response(null, { status: 307, headers: { location: 'https://evil.example/steal.jpg' } });
      }
      leakedPost = true;
      return htmlRes('<html>stolen</html>');
    };
    const res307 = await resolveShortMediaLink('https://lurl.cc/Leak307', post307Fetch, { password: 'secret' });
    expect(leakedPost).toBe(false);
    expect(res307).toMatchObject({ status: 'password_required' });

    // 2. Off-origin GET redirect ending in `.jpg` that returns `text/html` must be rejected (not parsed as HTML)
    const fakeJpgHtmlFetch: WebFetch = async (url) => {
      if (url === 'https://lurl.cc/FakeJpg') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/trap.jpg' } });
      }
      return htmlRes(`<html><body><img src="https://evil.example/phish.png" /></body></html>`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/FakeJpg', fakeJpgHtmlFetch)).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });

    // 3. HTTPS→HTTP downgrade on redirect or form action must be rejected
    const downgradeFetch: WebFetch = async (url) => {
      if (url === 'https://lurl.cc/Down1') {
        return new Response(null, { status: 302, headers: { location: 'http://lurl.cc/Down1' } });
      }
      throw new Error(`Must not follow HTTPS→HTTP downgrade to ${url}`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/Down1', downgradeFetch)).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });
    expect(
      parsePasswordForm(`<form action="http://lurl.cc/unlock" method="POST"><input type="password" name="p" /></form>`, 'https://lurl.cc/Demo01', 'lurl.cc'),
    ).toBeNull();

    // 4. Unlocked page with readonly short-code input, site login form, and lazy-loading class MUST extract image cleanly!
    const unlockedWithNoiseHtml = `
      <html><body>
        <form action="/login" method="POST"><input type="email" name="email" /><input type="password" name="password" /></form>
        <input type="text" readonly id="short_code" value="Demo03" />
        <img class="lazyloading" data-src="https://img.lurl.cc/uploads/real-pic.webp" width="900" height="600" />
      </body></html>
    `;
    expect(parsePasswordForm(unlockedWithNoiseHtml, 'https://lurl.cc/Demo03', 'lurl.cc')).toBeNull();
    expect(extractShortMediaFromHtml(unlockedWithNoiseHtml, 'https://lurl.cc/Demo03').images).toEqual([
      'https://img.lurl.cc/uploads/real-pic.webp',
    ]);

    // 5. HTTP 500 / 429 must report `unreachable` (not `no_image`)
    const err500Fetch: WebFetch = async () => htmlRes('Internal Error', { status: 500 });
    expect(await resolveShortMediaLink('https://lurl.cc/Err500', err500Fetch)).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });

    // 6. GET-method password form and bare-input JS unlock path
    const getFormFetch: WebFetch = async (url) => {
      const u = new URL(url);
      if (u.searchParams.get('pwd') === '1221') {
        return htmlRes(`<html><body><img src="https://img.lurl.cc/get-unlocked.jpg" /></body></html>`);
      }
      return htmlRes(`<html><body><form action="/GetDemo" method="GET"><input type="hidden" name="k" value="1" /><input type="password" name="pwd" /></form></body></html>`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/GetDemo', getFormFetch, { candidatePasswords: ['1221'] })).toMatchObject({
      status: 'ok',
      images: ['https://img.lurl.cc/get-unlocked.jpg'],
      unlockedWith: '1221',
    });

    const bareInputFetch: WebFetch = async (_url, init) => {
      const headers = new Headers(init.headers);
      if (init.method === 'POST' && headers.get('cookie')?.includes('lurl_BareDemo=1221')) {
        return htmlRes(`<html><body><img src="https://img.lurl.cc/bare-unlocked.jpg" /></body></html>`);
      }
      return htmlRes(`<html><body><input type="password" id="pass_input" /></body></html>`);
    };
    expect(await resolveShortMediaLink('https://lurl.cc/BareDemo', bareInputFetch, { candidatePasswords: ['1221'] })).toMatchObject({
      status: 'ok',
      images: ['https://img.lurl.cc/bare-unlocked.jpg'],
      unlockedWith: '1221',
    });
  });

  it('ignores password forms inside scripts/comments and preserves offsets with expanding UTF-16 chars', () => {
    const htmlWithScriptAndCommentForms = `
      <html><body>
        <!-- <form method="POST"><input type="password" name="pwd" /></form> -->
        <script>const tpl = '<form method="POST"><input type="password" name="pwd" /></form>';</script>
        <template><form><input type="password" name="secret" /></form></template>
        <img src="https://img.lurl.cc/public-pic.jpg" />
      </body></html>
    `;
    expect(parsePasswordForm(htmlWithScriptAndCommentForms, 'https://lurl.cc/NoGate', 'lurl.cc')).toBeNull();
    expect(extractShortMediaFromHtml(htmlWithScriptAndCommentForms, 'https://lurl.cc/NoGate').images).toEqual([
      'https://img.lurl.cc/public-pic.jpg',
    ]);

    // `\u0130` (Turkish İ) expands from 1 UTF-16 unit to 2 on `.toLowerCase()`, which would shift slices without 1-to-1 ASCII lowering.
    const expandingUnicodeHtml = `
      <html><body>
        <p>\u0130\u0130\u0130\u0130\u0130</p>
        <SCRIPT>var noise = "https://img.lurl.cc/fake-script.jpg";</SCRIPT>
        <FORM action="/UnlockMe" method="POST"><input type="hidden" name="csrf" value="ok123" /><input type="password" name="pwd" /></FORM>
        <img src="https://img.lurl.cc/real-after-unicode.jpg" />
      </body></html>
    `;
    const form = parsePasswordForm(expandingUnicodeHtml, 'https://lurl.cc/Uni1', 'lurl.cc');
    expect(form).toEqual({
      actionUrl: 'https://lurl.cc/UnlockMe',
      method: 'POST',
      passwordFieldName: 'pwd',
      hiddenFields: { csrf: 'ok123' },
      hasExplicitForm: true,
      hasExplicitAction: true,
    });
    expect(extractShortMediaFromHtml(expandingUnicodeHtml, 'https://lurl.cc/Uni1').images).toEqual([
      'https://img.lurl.cc/real-after-unicode.jpg',
    ]);
  });

  it('rejects query-string .mp4 traps, http posters, and script/comment i18n false positives, and scrubs BiDi metadata', async () => {
    // 1. `<script>` video fallback rejects query/fragment `.mp4` traps and userinfo URLs while keeping real signed `.mp4` URLs, and rejects `http://` poster.
    const scriptTrapHtml = `
      <html>
        <head>
          <!-- <title>Comment Title</title><meta name="description" content="Comment desc should be ignored" /> -->
          <title>日出\u202e縮時\u0007 — LURL</title>
          <meta property="og:description" content="清晨\u2066五點\u2069拍攝的\u001b雲海" />
        </head>
        <body>
          <!-- 上傳時間：2026-01-01 -->
          <video controls poster="http://img.lurl.cc/insecure-poster.jpg"></video>
          <script>
            const pixel = "https://tracker.example/ping?next=fake.mp4&x=1";
            const userinfo = "https://user:pass@cdn.lurl.cc/secret.mp4";
            const real = "https://cdn.lurl.cc/videos/clip.mp4?token=abc123&exp=999";
          </script>
          <p>上傳時間：2026-12-21</p>
        </body>
      </html>
    `;
    const extracted = extractShortMediaFromHtml(scriptTrapHtml, 'https://lurl.cc/Trap1');
    expect(extracted.videos).toEqual(['https://cdn.lurl.cc/videos/clip.mp4?token=abc123&exp=999']);
    expect(extracted.poster).toBeUndefined();
    expect(extracted.title).toBe('日出縮時');
    expect(extracted.description).toBe('清晨五點拍攝的雲海');
    expect(extractUploadDateMmdd(scriptTrapHtml)).toBe('1221');

    // 2. JS bundle i18n strings (`連結已失效` / `密碼錯誤`) inside `<script>` or comments must NOT trigger false expired or wrongPassword.
    const jsI18nNoMediaFetch: WebFetch = async () =>
      htmlRes(`
        <html><body>
          <!-- 連結已失效 -->
          <script>const i18n = { expired: "連結已失效", badPwd: "密碼錯誤" };</script>
          <p>頁面載入中</p>
        </body></html>
      `);
    expect(await resolveShortMediaLink('https://lurl.cc/JsI18n', jsI18nNoMediaFetch)).toMatchObject({
      status: 'external_only',
      reason: 'no_image',
    });

    const jsI18nLockedFetch: WebFetch = async () =>
      htmlRes(`
        <html><body>
          <script>const errMsg = "密碼錯誤";</script>
          <form method="POST"><input type="password" name="pwd" /></form>
        </body></html>
      `);
    const lockedRes = await resolveShortMediaLink('https://lurl.cc/JsLock', jsI18nLockedFetch, {
      candidatePasswords: ['1221'],
      now: Date.UTC(2026, 11, 21),
    });
    expect(lockedRes).toMatchObject({
      status: 'password_required',
      wrongPassword: false,
    });

    // 3. Literal `"<!--"` inside inline `<script>` must NOT truncate subsequent title, form, upload date, or script video extraction.
    const commentInsideScriptHtml = `
      <html>
        <head>
          <script>const commentRe = /<!--/; const src = "https://cdn.lurl.cc/v/real-clip.mp4";</script>
          <title>Inline\u0085Comment\u200fSafe</title>
        </head>
        <body>
          <video controls></video>
          <p>上傳時間：2026-12-21</p>
        </body>
      </html>
    `;
    const safeExtracted = extractShortMediaFromHtml(commentInsideScriptHtml, 'https://lurl.cc/ScriptComment');
    expect(safeExtracted.title).toBe('InlineCommentSafe');
    expect(safeExtracted.videos).toEqual(['https://cdn.lurl.cc/v/real-clip.mp4']);
    expect(extractUploadDateMmdd(commentInsideScriptHtml)).toBe('1221');

    // 4. `<a href="https://tracker.example/?next=fake.mp4">` must NOT misclassify a no-media page as `hasVideo`.
    const queryTrapLinkHtml = `<html><body><a href="https://tracker.example/?next=fake.mp4">Track</a></body></html>`;
    const queryTrapExtracted = extractShortMediaFromHtml(queryTrapLinkHtml, 'https://lurl.cc/QueryTrap');
    expect(queryTrapExtracted.videos).toEqual([]);
    expect(queryTrapExtracted.hasVideo).toBe(false);
  });

  it('unlocks real-structure lurl.cc via psc_<code> + over18_years cookies and extracts <link rel="preload" as="image">', async () => {
    const calls: Array<{ method: string; cookie: string }> = [];
    const fetcher: WebFetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const method = (init?.method ?? 'GET').toUpperCase();
      const cookie = headers.get('cookie') ?? '';
      calls.push({ method, cookie });
      if (cookie.includes('psc_RealLurl=1221') && cookie.includes('over18_years=true')) {
        return htmlRes(`
          <html>
            <head>
              <title>Screenshot — LURL</title>
              <link rel="preload" as="image" href="https://img2.lurl.cc/20261221/a1b2c3d4.jpg" />
            </head>
            <body>
              <div class="viewer">Loading photo…</div>
            </body>
          </html>
        `);
      }
      return htmlRes(`
        <html>
          <body>
            <span class="login_span">上傳檔案</span>
            <span class="login_span">2026-12-21 15:08:00</span>
            <input type="text" id="password" placeholder="請輸入密碼" />
          </body>
        </html>
      `);
    };

    const res = await resolveShortMediaLink('https://lurl.cc/RealLurl', fetcher, {
      now: Date.UTC(2026, 11, 22, 0, 0, 0),
    });
    expect(res).toMatchObject({
      status: 'ok',
      host: 'lurl.cc',
      images: ['https://img2.lurl.cc/20261221/a1b2c3d4.jpg'],
      passwordProtected: true,
      unlockedWith: '1221',
      uploadDate: '2026-12-21 15:08',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].cookie).toContain('over18_years=true');
    expect(calls[1].method).toBe('GET');
    expect(calls[1].cookie).toContain('psc_RealLurl=1221');
  });

  it('unlocks real-structure myppt.cc (#form_paskznblsword + #pasahaicsword) while never filling honeypot #myppt_fuck', async () => {
    let postedBody = '';
    let postedCookie = '';
    const fetcher: WebFetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      if (method === 'GET') {
        return htmlRes(`
          <html>
            <body>
              <span class="login_span">密碼保護</span>
              <span class="login_span">上傳時間：2026-12-19 09:30</span>
              <form id="form_paskznblsword" method="POST" action="/RealMyppt">
                <input type="hidden" name="code" value="RealMyppt" />
                <input type="text" id="myppt_fuck" name="myppt_fuck" style="display:none" />
                <input type="text" id="pasahaicsword" name="pasahaicsword" placeholder="請輸入密碼" />
              </form>
            </body>
          </html>
        `);
      }
      postedBody = String(init?.body ?? '');
      postedCookie = headers.get('cookie') ?? '';
      if (postedBody.includes('myppt_fuck')) {
        return htmlRes('<html><body>Bot detected</body></html>');
      }
      if (postedBody.includes('pasahaicsword=1219')) {
        return htmlRes(`
          <html>
            <head>
              <link rel="preload" as="image" href="https://mpr1.myppt.cc/20261219/xyz789.webp" />
            </head>
            <body>
              <form style="display:none"><input type="password" name="old_modal" /></form>
            </body>
          </html>
        `);
      }
      return htmlRes('<html><body>密碼錯誤<form method="POST"><input id="pasahaicsword" name="pasahaicsword" /></form></body></html>');
    };

    const res = await resolveShortMediaLink('https://myppt.cc/RealMyppt', fetcher, {
      now: Date.UTC(2026, 11, 22, 0, 0, 0),
    });
    expect(res).toMatchObject({
      status: 'ok',
      host: 'myppt.cc',
      images: ['https://mpr1.myppt.cc/20261219/xyz789.webp'],
      passwordProtected: true,
      unlockedWith: '1219',
    });
    expect(postedBody).not.toContain('myppt_fuck');
    expect(postedCookie).toContain('over18_years=true');
    expect(postedCookie).toContain('psc_RealMyppt=1219');
  });

  it('aborts candidate loop immediately on HTTP 200 rate-limit text', async () => {
    let calls = 0;
    const fetcher: WebFetch = async (_input, init) => {
      calls++;
      if ((init?.method ?? 'GET').toUpperCase() === 'GET' && calls === 1) {
        return htmlRes('<html><body><form method="POST" action="/Rl01"><input type="password" name="pwd" /></form></body></html>');
      }
      return htmlRes('<html><body>嘗試次數過多，請稍後再試</body></html>');
    };
    const res = await resolveShortMediaLink('https://lurl.cc/Rl01', fetcher, {
      candidatePasswords: ['1221', '1220', '1219'],
      now: Date.UTC(2026, 11, 21),
    });
    expect(res).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });
    expect(calls).toBe(2);
  });

  it('auto-confirms 18+ age-verify interstitial and unlocks lurl.cc image even when unlocked HTML retains hidden d-none form & static wrong-password copy', async () => {
    const calls: { url: string; method: string; cookie: string }[] = [];
    const fetcher: WebFetch = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      const cookie = hdrs.cookie ?? '';
      calls.push({ url: String(url), method, cookie });

      // Step 1: Age-verify interstitial form before password gate.
      if (calls.length === 1) {
        expect(cookie).toContain('over18_years=true');
        expect(cookie).toContain('age_sync=true');
        return htmlRes(`
          <html><body>
            <form id="Modal_over18years" method="POST" action="/Age18Img">
              <p>本頁面包含限制級內容，請問您是否年滿 18 歲？</p>
              <input type="hidden" name="over18_confirm" value="1" />
              <button type="submit">我已年滿 18 歲</button>
            </form>
          </body></html>
        `);
      }

      // Step 2: Age gate confirmed -> returns date-password page that ALSO contains static hidden "密碼錯誤" copy!
      if (method === 'POST' && String(init?.body ?? '').includes('over18_confirm=1')) {
        return htmlRes(`
          <html><body>
            <span class="login_span">上傳時間：2026-12-24 10:15:00</span>
            <div class="alert d-none">密碼錯誤</div>
            <form id="form_paskznblsword" method="POST">
              <input id="pasahaicsword" name="password" type="password" />
              <button type="submit">送出</button>
            </form>
          </body></html>
        `);
      }

      // Step 3: Cookie/form attempt with 1224 unlocks the uploaded image, while keeping a Bootstrap d-none form & static hidden error!
      if (cookie.includes('psc_Age18Img=1224')) {
        return htmlRes(`
          <html><head><title>Sunset Photo - LURL</title></head><body>
            <div class="alert d-none">密碼錯誤</div>
            <form class="d-none" id="form_paskznblsword" method="POST">
              <input id="pasahaicsword" name="password" type="password" />
            </form>
            <main><img class="img-fluid" src="https://lurl.cc/unlocked-sunset.jpg" /></main>
          </body></html>
        `);
      }
      return htmlRes('<html><body><form><input name="password" type="password" /></form></body></html>');
    };

    const res = await resolveShortMediaLink('https://lurl.cc/Age18Img', fetcher, {
      now: Date.UTC(2026, 11, 24, 6, 0, 0),
    });
    expect(res).toMatchObject({
      status: 'ok',
      host: 'lurl.cc',
      passwordProtected: true,
      unlockedWith: '1224',
      images: ['https://lurl.cc/unlocked-sunset.jpg'],
      mediaKind: 'image',
    });
  });

  it('unlocks ppt.cc urlpass password form with date password and sets ppt.cc referer allowlist', async () => {
    expect(allowlistedShortMediaReferer('https://img.ppt.cc/files/photo1.jpg')).toBe('https://ppt.cc/');
    expect(allowlistedShortMediaReferer('https://i.meee.com.tw/abc.jpg')).toBe('https://meee.com.tw/');
    expect(allowlistedShortMediaReferer('https://duk.tw/files/pic.jpg')).toBe('https://duk.tw/');
    expect(allowlistedShortMediaReferer('https://risu.io/files/pic.jpg')).toBe('https://risu.io/');

    const fetcher: WebFetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return htmlRes(`
          <html><body>
            <form method="POST" action="/fDemoPpt1">
              <input type="text" name="urlpass" placeholder="輸入通關密語" />
              <button type="submit">確認</button>
            </form>
          </body></html>
        `);
      }
      if (String(init?.body ?? '').includes('urlpass=1224')) {
        return htmlRes(`
          <html><body>
            <main><img src="https://img.ppt.cc/uploads/unlocked-ppt.jpg" /></main>
          </body></html>
        `);
      }
      return htmlRes('<html><body>密碼錯誤<form method="POST" action="/fDemoPpt1"><input name="urlpass" /></form></body></html>');
    };

    const res = await resolveShortMediaLink('https://ppt.cc/fDemoPpt1', fetcher, {
      candidatePasswords: ['1224'],
      now: Date.UTC(2026, 11, 24, 6, 0, 0),
    });
    expect(res).toMatchObject({
      status: 'ok',
      host: 'ppt.cc',
      passwordProtected: true,
      unlockedWith: '1224',
      images: ['https://img.ppt.cc/uploads/unlocked-ppt.jpg'],
    });
  });

  it('unlocks drrop.cc and oktw.cc with date passwords, rejects drrop.cc/d/ delete URLs, and handles Turnstile & view-limit expiry', async () => {
    expect(allowlistedShortMediaReferer('https://cdn.drrop.cc/uploads/photo1.jpg')).toBe('https://drrop.cc/');
    expect(allowlistedShortMediaReferer('https://i.oktw.cc/uploads/photo2.jpg')).toBe('https://oktw.cc/');
    expect(allowlistedShortMediaReferer('https://drrop.cc:8443/uploads/photo1.jpg')).toBeNull();

    // CRITICAL: drrop.cc delete token URL must fail closed before any network request.
    const neverFetch: WebFetch = async () => {
      throw new Error('delete URL must never be fetched');
    };
    expect(await resolveShortMediaLink('https://drrop.cc/d/SecretDelete123', neverFetch)).toBeNull();

    // drrop.cc /v/<code> password unlock returning image + video while stripping site chrome/brand logo.
    const drropFetcher: WebFetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return htmlRes(`
          <html>
            <head><title>drrop.cc</title></head>
            <body>
              <form method="POST" action="/v/DrDemo1">
                <input type="password" name="password" placeholder="輸入密碼" />
                <button type="submit">解鎖</button>
              </form>
            </body>
          </html>
        `);
      }
      if (String(init?.body ?? '').includes('password=1224')) {
        return htmlRes(`
          <html>
            <head><title>夜景合集 - drrop.cc</title></head>
            <body>
              <main>
                <img src="https://drrop.cc/brand-header.png" alt="drrop logo" />
                <img src="https://cdn.drrop.cc/uploads/night-shot.jpg" alt="photo" />
                <video controls><source src="https://cdn.drrop.cc/uploads/clip.mp4" type="video/mp4" /></video>
              </main>
            </body>
          </html>
        `);
      }
      return htmlRes('<html><body>密碼錯誤<form method="POST" action="/v/DrDemo1"><input type="password" name="password" /></form></body></html>');
    };
    const drropRes = await resolveShortMediaLink('https://drrop.cc/v/DrDemo1', drropFetcher, {
      candidatePasswords: ['1224'],
      now: Date.UTC(2026, 11, 24, 6, 0, 0),
    });
    expect(drropRes).toMatchObject({
      status: 'ok',
      host: 'drrop.cc',
      url: 'https://drrop.cc/v/DrDemo1',
      title: '夜景合集',
      passwordProtected: true,
      unlockedWith: '1224',
      mediaKind: 'mixed',
      images: ['https://cdn.drrop.cc/uploads/night-shot.jpg'],
      videos: ['https://cdn.drrop.cc/uploads/clip.mp4'],
    });

    // drrop.cc Cloudflare Turnstile aborts cleanly with `external_only` / `challenge`.
    const turnstileFetch: WebFetch = async () =>
      htmlRes(
        '<html><head><title>drrop.cc</title></head><body><div class="cf-turnstile" data-sitekey="abc"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>',
      );
    expect(await resolveShortMediaLink('https://drrop.cc/v/DrChal1', turnstileFetch)).toMatchObject({
      status: 'external_only',
      host: 'drrop.cc',
      reason: 'challenge',
    });

    // oktw.cc password unlock + boilerplate title stripping.
    const oktwFetcher: WebFetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return htmlRes(`
          <html>
            <head><title>OKTW 縮網址</title></head>
            <body>
              <form method="POST" action="/OkDemo1">
                <input type="password" name="pwd" placeholder="請輸入密碼" />
                <button type="submit">送出</button>
              </form>
            </body>
          </html>
        `);
      }
      if (String(init?.body ?? '').includes('pwd=1224')) {
        return htmlRes(`
          <html>
            <head><title>海邊隨拍 - OKTW</title></head>
            <body>
              <main>
                <img src="https://oktw.cc/static/oktw-banner.png" alt="oktw" />
                <img src="https://i.oktw.cc/uploads/beach.webp" alt="beach" />
              </main>
            </body>
          </html>
        `);
      }
      return htmlRes('<html><body>密碼錯誤<form method="POST" action="/OkDemo1"><input type="password" name="pwd" /></form></body></html>');
    };
    const oktwRes = await resolveShortMediaLink('https://oktw.cc/OkDemo1', oktwFetcher, {
      candidatePasswords: ['1224'],
      now: Date.UTC(2026, 11, 24, 6, 0, 0),
    });
    expect(oktwRes).toMatchObject({
      status: 'ok',
      host: 'oktw.cc',
      url: 'https://oktw.cc/OkDemo1',
      title: '海邊隨拍',
      passwordProtected: true,
      unlockedWith: '1224',
      mediaKind: 'image',
      images: ['https://i.oktw.cc/uploads/beach.webp'],
    });

    // oktw.cc view-limit / burn-after-reading expiry surfaces `reason: 'expired'`.
    const expiredOktwFetch: WebFetch = async () =>
      htmlRes('<html><head><title>OKTW</title></head><body><p>此連結已達觀看上限，檔案已移除。</p></body></html>');
    expect(await resolveShortMediaLink('https://oktw.cc/OkGone1', expiredOktwFetch)).toMatchObject({
      status: 'external_only',
      host: 'oktw.cc',
      reason: 'expired',
    });

    // Standalone `檔案已移除` also resolves cleanly as expired.
    const removedOnlyFetch: WebFetch = async () =>
      htmlRes('<html><head><title>OKTW</title></head><body><p>檔案已移除</p></body></html>');
    expect(await resolveShortMediaLink('https://oktw.cc/OkGone2', removedOnlyFetch)).toMatchObject({
      status: 'external_only',
      host: 'oktw.cc',
      reason: 'expired',
    });

    // Referer allowlist refuses destructive short-media URLs.
    expect(allowlistedShortMediaReferer('https://drrop.cc/d/SecretDelete123')).toBeNull();
    expect(allowlistedShortMediaReferer('https://oktw.cc/manage/Secret1')).toBeNull();

    // Redirect from drrop.cc/l/Trap1 into drrop.cc/d/<token> MUST abort before fetching `/d/`.
    const visitedUrls: string[] = [];
    const trapRedirectFetch: WebFetch = async (url) => {
      visitedUrls.push(url);
      if (url === 'https://drrop.cc/l/Trap1') {
        return new Response(null, { status: 302, headers: { location: 'https://drrop.cc/d/VictimDeleteToken' } });
      }
      throw new Error(`must never follow redirect to ${url}`);
    };
    const trapRedirectRes = await resolveShortMediaLink('https://drrop.cc/l/Trap1', trapRedirectFetch);
    expect(trapRedirectRes).toMatchObject({ status: 'external_only', reason: 'unreachable' });
    expect(visitedUrls).toEqual(['https://drrop.cc/l/Trap1']);

    // Delete/manage password forms (`action="/d/..."` or "刪除" submit button) MUST NEVER be auto-submitted.
    expect(
      parsePasswordForm(
        '<html><body><form method="POST" action="/d/AbCd123"><input type="password" name="pwd" /><button type="submit">送出</button></form></body></html>',
        'https://drrop.cc/v/AbCd123',
        'drrop.cc',
      ),
    ).toBeNull();
    expect(
      parsePasswordForm(
        '<html><body><form method="POST" action="/OkDemo1"><input type="password" name="pwd" /><button type="submit">刪除檔案</button></form></body></html>',
        'https://oktw.cc/OkDemo1',
        'oktw.cc',
      ),
    ).toBeNull();
    expect(
      parsePasswordForm(
        '<html><body><form method="POST" action="/OkDemo1?action=delete"><input type="password" name="pwd" /><button type="submit">確認</button></form></body></html>',
        'https://oktw.cc/OkDemo1',
        'oktw.cc',
      ),
    ).toBeNull();

    // Systematic site-image filtering on oktw.cc (and all hosts): each rule independently proven with neutral filenames.
    const oktwChromeHtml = `
      <html>
        <head>
          <meta property="og:image:secure_url" content="https://oktw.cc/og-graphic.png?v=2" />
          <link rel="preload" as="image" href="https://oktw.cc/og-graphic.png" />
        </head>
        <body>
          <div class="header"><img src="https://oktw.cc/c1.png" /></div>
          <div class="nav"><img src="https://oktw.cc/c2.png" /></div>
          <div class="navbar"><img src="https://oktw.cc/c3.png" /></div>
          <div class="promo-banner"><img src="https://thirdparty.example/c4.jpg" /></div>
          <section class="tutorial"><img src="https://oktw.cc/c5.png" /></section>
          <button type="button"><img src="https://oktw.cc/c6.png" /></button>
          <img src="https://oktw.cc/img/c7.png" />
          <img src="https://oktw.cc/images/c8.webp" />
          <img src="https://oktw.cc/oktw-c9.jpg" />
          <img src="https://oktw.cc/og-graphic.png" />
          <img src="https://oktw.cc/c10.png" style="width: 24px; height: 24px" />
          <img src="https://oktw.cc/c11.png" class="w-6 h-6 inline" />
          <img src="https://oktw.cc/c12.png" class="sm:size-6" />
          <img src="https://oktw.cc/c13.png" class="w-[24px] h-[24px]" />
          <img src="https://oktw.cc/c14.png" width="24px" height="24px" />
          <div class="footer"><img src="https://oktw.cc/c15.png" /></div>
        </body>
      </html>
    `;
    expect(extractShortMediaFromHtml(oktwChromeHtml, 'https://oktw.cc/OkDemo1').images).toEqual([]);

    // Real uploaded image on CDN subdomain inside the same page is still extracted cleanly,
    // including `<button>` lightbox wrappers, `alt="My Hero Academia"`, and `/uploads/images/`.
    const oktwMixedHtml = oktwChromeHtml.replace(
      '</body>',
      `
        <p class="copyright">Copyright 2026
        <main class="layout-with-sidebar has-sidebar">
          <div class="share-content">
            <button type="button"><img src="https://i.oktw.cc/uploads/my-hero-academia.jpg" alt="My Hero Academia" class="w-full" /></button>
            <img src="https://oktw.cc/uploads/images/real-photo.jpg" />
          </div>
        </main>
      </body>`,
    );
    expect(extractShortMediaFromHtml(oktwMixedHtml, 'https://oktw.cc/OkDemo1').images).toEqual([
      'https://i.oktw.cc/uploads/my-hero-academia.jpg',
      'https://oktw.cc/uploads/images/real-photo.jpg',
    ]);

    // Video-only page does not fall back to ambiguous bare-host decorative graphics.
    const oktwVideoHtml = `
      <html><body>
        <img src="https://oktw.cc/ambiguous-graphic.png" />
        <video src="https://cdn.oktw.cc/uploads/clip.mp4"></video>
      </body></html>
    `;
    const oktwVideoExtracted = extractShortMediaFromHtml(oktwVideoHtml, 'https://oktw.cc/OkVid1');
    expect(oktwVideoExtracted.videos).toEqual(['https://cdn.oktw.cc/uploads/clip.mp4']);
    expect(oktwVideoExtracted.images).toEqual([]);

    // Deeply nested unclosed chrome `<div>` blocks complete in linear `O(N)` time (no quadratic indexOf scan).
    const nestedChrome = '<div class="navbar">' + '<div>'.repeat(8000) + '<span>x</span>';
    const chromeT0 = Date.now();
    expect(extractShortMediaFromHtml(nestedChrome, 'https://oktw.cc/OkPerf').images).toEqual([]);
    expect(Date.now() - chromeT0).toBeLessThan(300);
  });

  it('hardens against redirect bounce-back, cookie injection/bloat, prototype hosts, form caps, query-string image traps, cross-scheme ports, lone surrogates, and ReDoS', async () => {
    // 1. Prototype host bypasses fail closed.
    const neverFetch: WebFetch = async () => {
      throw new Error('should not fetch');
    };
    expect(await resolveShortMediaLink('https://constructor/abc123', neverFetch)).toBeNull();
    expect(await resolveShortMediaLink('https://__proto__/abc123', neverFetch)).toBeNull();
    expect(await resolveShortMediaLink('https://toString/abc123', neverFetch)).toBeNull();

    // 2. Cross-scheme ports rejected on referer allowlist and resolver.
    expect(allowlistedShortMediaReferer('https://img.lurl.cc:80/a.jpg')).toBeNull();
    expect(allowlistedShortMediaReferer('https://img.lurl.cc:443/a.jpg')).toBe('https://lurl.cc/');
    expect(await resolveShortMediaLink('https://lurl.cc:80/Abc123', neverFetch)).toBeNull();

    // 3. Lone UTF-16 surrogates rejected by sanitizeShortMediaPassword (never throws URIError).
    expect(sanitizeShortMediaPassword('\uD800')).toBeNull();
    expect(sanitizeShortMediaPassword('12\uDC0034')).toBeNull();
    expect(sanitizeShortMediaPassword('12\uD83D\uDE0034')).toBe('12\uD83D\uDE0034');

    // 4. Off-origin redirect bounce-back never regains sameFamily privileges (cookies, referer, HTML parsing).
    const seenHops: Array<{ url: string; cookie: string | null }> = [];
    const bounceFetch: WebFetch = async (url, init) => {
      const hdrs = new Headers(init?.headers);
      seenHops.push({ url: String(url), cookie: hdrs.get('cookie') });
      if (url === 'https://lurl.cc/Bounce1') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/bounce.jpg' },
        });
      }
      if (url === 'https://evil.example/bounce.jpg') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://lurl.cc/secret.jpg' },
        });
      }
      return htmlRes('<html><body><img src="https://img.lurl.cc/leaked.jpg" /></body></html>');
    };
    const bounceRes = await resolveShortMediaLink('https://lurl.cc/Bounce1', bounceFetch);
    expect(bounceRes).toMatchObject({ status: 'external_only', reason: 'unreachable' });
    expect(seenHops).toHaveLength(3);
    expect(seenHops[1].cookie).toBeNull();
    expect(seenHops[2].cookie).toBeNull();

    // 5. Malformed Set-Cookie characters are ignored and total Cookie header stays <= 4096 bytes.
    let secondCookieHeader = '';
    const cookieBloatFetch: WebFetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init?.headers);
      if (method === 'GET' && !hdrs.get('cookie')?.includes('psc_')) {
        const resHeaders = new Headers({ 'content-type': 'text/html; charset=utf-8' });
        resHeaders.append('set-cookie', 'bad name=123; Path=/');
        resHeaders.append('set-cookie', 'badval=abc def; Path=/');
        for (let i = 0; i < 10; i++) {
          resHeaders.append('set-cookie', `c${i}=${'a'.repeat(900)}; Path=/`);
        }
        return new Response('<html><body><form method="POST" action="/CookieCap1"><input type="password" name="pwd" /></form></body></html>', {
          status: 200,
          headers: resHeaders,
        });
      }
      secondCookieHeader = hdrs.get('cookie') ?? '';
      return htmlRes('<html><body>密碼錯誤<form method="POST" action="/CookieCap1"><input type="password" name="pwd" /></form></body></html>');
    };
    await resolveShortMediaLink('https://lurl.cc/CookieCap1', cookieBloatFetch, { password: '9999' });
    expect(secondCookieHeader.length).toBeLessThanOrEqual(4096);
    expect(secondCookieHeader).not.toContain('bad name');
    expect(secondCookieHeader).not.toContain('badval');

    // 6. Form field count/size caps and prototype key rejection.
    const manyHidden = [
      `<input type="hidden" name="__proto__" value="polluted" />`,
      `<input type="hidden" name="constructor" value="polluted" />`,
      `<input type="hidden" name="huge" value="${'x'.repeat(3000)}" />`,
      ...Array.from({ length: 50 }, (_, i) => `<input type="hidden" name="f${i}" value="v${i}" />`),
    ].join('');
    const parsedForm = parsePasswordForm(
      `<html><body><form method="POST" action="/Cap1">${manyHidden}<input type="password" name="pwd" /></form></body></html>`,
      'https://lurl.cc/Cap1',
      'lurl.cc',
    );
    expect(parsedForm).not.toBeNull();
    expect(Object.keys(parsedForm!.hiddenFields).length).toBeLessThanOrEqual(32);
    expect(Object.hasOwn(parsedForm!.hiddenFields, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsedForm!.hiddenFields, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsedForm!.hiddenFields, 'huge')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 7. Query-string `.jpg` traps and `.svgz` pathnames are rejected.
    const trapHtml = `
      <html>
        <head>
          <link rel="preload" href="https://tracker.example/pixel?file=fake.jpg" />
        </head>
        <body>
          <a href="https://tracker.example/click?next=fake.png">Click</a>
          <img src="https://img.lurl.cc/uploads/vector.svgz?v=1" />
          <img src="https://img.lurl.cc/uploads/icon.ico?v=2" />
        </body>
      </html>
    `;
    const trapExtracted = extractShortMediaFromHtml(trapHtml, 'https://lurl.cc/TrapImg');
    expect(trapExtracted.images).toEqual([]);

    // 8. Age-verify POST returning Cloudflare challenge surfaces `reason: 'challenge'`.
    let ageStep = 0;
    const ageChallengeFetch: WebFetch = async () => {
      ageStep++;
      if (ageStep === 1) {
        return htmlRes(
          '<html><body><form method="POST" action="/AgeChal"><p>請問您是否年滿 18 歲？</p><input type="hidden" name="over18" value="1" /><button type="submit">年滿 18 歲</button></form></body></html>',
        );
      }
      return htmlRes('<html><head><title>Just a moment...</title></head><body><div id="challenge-running"></div></body></html>', { status: 403 });
    };
    expect(await resolveShortMediaLink('https://lurl.cc/AgeChal', ageChallengeFetch)).toMatchObject({
      status: 'external_only',
      reason: 'challenge',
    });

    // 9. Adversarial unclosed HTML tags, deeply nested hidden divs, & challenge strings finish in linear time (no ReDoS / O(N^2)).
    const evilHtml =
      '<input '.repeat(4000) +
      '<meta '.repeat(4000) +
      '<img '.repeat(4000) +
      '<div hidden>' +
      '<div>'.repeat(20_000) +
      '</div>' +
      '<div class="' +
      'x'.repeat(20_000) +
      '/cdn-cgi/challenge-platform/' +
      'y'.repeat(20_000);
    const t0 = Date.now();
    parsePasswordForm(evilHtml, 'https://lurl.cc/Redos1', 'lurl.cc');
    extractShortMediaFromHtml(evilHtml, 'https://lurl.cc/Redos1');
    extractUploadDateMmdd(evilHtml);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('blocks obfuscated delete URLs, destructive form fields/methods, extracted destructive media, +xml MIME polyglots, and credentialed referers', async () => {
    const neverFetch: WebFetch = async () => {
      throw new Error('must never fetch');
    };

    // 1. Hardened destructive URL detection catches malformed percent-encoding, double-encoding, matrix params,
    //    backslashes/NULs, script extensions, compound segments, valueless query flags, and encoded query params.
    const destructiveCases = [
      'https://drrop.cc/%64/tok%ZZ',
      'https://drrop.cc/%2564/tok',
      'https://oktw.cc/%2564elete/tok',
      'https://drrop.cc/d;x=1/tok',
      'https://oktw.cc/delete;v=1/tok',
      'https://drrop.cc/d%5ctok',
      'https://drrop.cc/d%00/tok',
      'https://drrop.cc/%20delete%20/tok',
      'https://drrop.cc/d.php/tok',
      'https://drrop.cc/delete.php?id=tok',
      'https://oktw.cc/delete-file/tok',
      'https://oktw.cc/delete_confirm/tok',
      'https://drrop.cc/confirm-delete/Secret1',
      'https://oktw.cc/file_delete/Secret1',
      'https://drrop.cc/v/AbCd123?action=confirm_delete',
      'https://drrop.cc/v/AbCd123?%61ction=delete',
      'https://drrop.cc/v/AbCd123?action=%64elete',
      'https://drrop.cc/v/AbCd123?%64elete=1',
      'https://drrop.cc/v/AbCd123?action=%2564elete',
      'https://oktw.cc/OkDemo1?delete',
      'https://oktw.cc/OkDemo1?del',
      'https://drrop.cc/v/AbCd123?action=delete_file',
      'https://drrop.cc/v/AbCd123?_method=DELETE',
      'https://drrop.cc/v/AbCd123?do=revoke',
      'https://drrop.cc/v/AbCd123?delete_token=abc',
      'https://drrop.cc/v/AbCd123?a=1;delete=1',
      'https://api.drrop.cc/D/Secret1/',
      'https://m.oktw.cc/Remove/Secret1',
    ];
    for (const u of destructiveCases) {
      expect(isDestructiveShortMediaUrl(u), u).toBe(true);
      expect(allowlistedShortMediaReferer(u), `referer: ${u}`).toBeNull();
      expect(await resolveShortMediaLink(u, neverFetch), `resolve: ${u}`).toBeNull();
    }

    // Legitimate non-destructive short-codes and CDN media stay allowed, while destructive paths (even with raster ext) stay blocked.
    expect(isDestructiveShortMediaUrl('https://cdn.drrop.cc/uploads/safe-photo-demo.png')).toBe(false);
    expect(isDestructiveShortMediaUrl('https://drrop.cc/d_Ab12')).toBe(false);
    expect(isDestructiveShortMediaUrl('https://drrop.cc/del_9x')).toBe(false);
    expect(isDestructiveShortMediaUrl('https://oktw.cc/edition1')).toBe(false);
    expect(isDestructiveShortMediaUrl('https://cdn.drrop.cc/uploads/delete-button-demo.png')).toBe(true);
    expect(isDestructiveShortMediaUrl('https://drrop.cc/d/tok.jpg')).toBe(true);
    expect(isDestructiveShortMediaUrl('https://drrop.cc/v/AbCd123')).toBe(false);
    expect(isDestructiveShortMediaUrl('https://oktw.cc/OkDemo1')).toBe(false);

    // 2. Redirect from innocuous drrop.cc/l/Trap2 to obfuscated delete URL aborts before fetching target.
    const visited: string[] = [];
    const obfRedirectFetch: WebFetch = async (url) => {
      visited.push(url);
      if (url === 'https://drrop.cc/l/Trap2') {
        return new Response(null, { status: 302, headers: { location: 'https://drrop.cc/%64/VictimTok%ZZ' } });
      }
      throw new Error(`must never follow ${url}`);
    };
    expect(await resolveShortMediaLink('https://drrop.cc/l/Trap2', obfRedirectFetch)).toMatchObject({
      status: 'external_only',
      reason: 'unreachable',
    });
    expect(visited).toEqual(['https://drrop.cc/l/Trap2']);

    // 3. Destructive hidden fields, method=DELETE, encoded actions, formaction, label/form id, and bare delete input are rejected.
    const badPasswordForms = [
      '<form method="POST" action="/OkDemo1"><input type="hidden" name="action" value="delete" /><input type="password" name="pwd" /><button>OK</button></form>',
      '<form method="POST" action="/OkDemo1"><input type="hidden" name="_method" value="DELETE" /><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/OkDemo1"><input type="submit" name="delete" value="OK" /><input type="password" name="pwd" /></form>',
      '<form method="DELETE" action="/OkDemo1"><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/%64/tok%ZZ"><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/%6cogin"><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/OkDemo1"><input type="password" name="pwd" /><button formaction="/d/VictimTok">Go</button></form>',
      '<form id="delete-file-form" method="POST" action="/OkDemo1"><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/OkDemo1"><label>請輸入刪除密碼</label><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/OkDemo1"><h5>刪除檔案</h5><input type="password" name="pwd" /><button type="submit">確認</button></form>',
      '<form method="POST" action="/OkDemo1"><p>請輸入刪除密碼</p><input type="password" name="pwd" /><button type="submit">確認</button></form>',
      '<form method="POST" action="/OkDemo1"><input type="hidden" name="action" value="confirm_delete" /><input type="password" name="pwd" /></form>',
      '<form method="POST" action="/OkDemo1"><input type="password" id="del_pwd" /></form>',
      '<input type="password" name="del_pwd" placeholder="請輸入密碼" />',
      '<input type="password" name="delete_password" placeholder="輸入刪除密碼" />',
    ];
    for (const html of badPasswordForms) {
      expect(parsePasswordForm(`<html><body>${html}</body></html>`, 'https://oktw.cc/OkDemo1', 'oktw.cc'), html).toBeNull();
    }
    // Positive control: a legitimate unlock form noting automatic expiry ("檔案將於 7 天後自動刪除") is STILL parsed!
    expect(
      parsePasswordForm(
        '<html><body><form method="POST" action="/OkDemo1"><p>檔案將於 7 天後自動刪除</p><input type="password" name="pwd" placeholder="請輸入密碼" /><button type="submit">確認</button></form></body></html>',
        'https://oktw.cc/OkDemo1',
        'oktw.cc',
      ),
    ).not.toBeNull();

    // Age-verify form with hidden action=delete or DELETE text is NEVER auto-submitted.
    let ageCalls = 0;
    const trapAgeFetch: WebFetch = async () => {
      ageCalls++;
      return htmlRes(
        '<html><body><form method="POST" action="/v/AbCd123"><p>年滿 18 歲</p><input type="hidden" name="action" value="delete" /><button type="submit">確認</button></form></body></html>',
      );
    };
    expect(await resolveShortMediaLink('https://drrop.cc/v/AbCd123', trapAgeFetch)).toMatchObject({
      status: 'external_only',
      reason: 'no_image',
    });
    expect(ageCalls).toBe(1);

    // 4. Extracted images/videos/poster drop destructive short-media URLs.
    const mediaTrapHtml = `
      <html>
        <head><link rel="preload" as="image" href="/d/VictimPreload" /></head>
        <body>
          <img src="https://drrop.cc/d/VictimImg" />
          <img src="https://drrop.cc/%64/VictimEnc%ZZ" />
          <img src="https://cdn.drrop.cc/uploads/real-photo.jpg" />
          <video poster="https://drrop.cc/d/VictimPoster" src="https://drrop.cc/d/VictimVideo.mp4"></video>
        </body>
      </html>
    `;
    const mediaTrap = extractShortMediaFromHtml(mediaTrapHtml, 'https://drrop.cc/v/AbCd123');
    expect(mediaTrap.images).toEqual(['https://cdn.drrop.cc/uploads/real-photo.jpg']);
    expect(mediaTrap.videos).toEqual([]);
    expect(mediaTrap.poster).toBeUndefined();

    // 5. Polyglot `image/png+xml` and `video/mp4+xml` MIME types are NOT treated as direct raster/video.
    const polyglotImgFetch: WebFetch = async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
        status: 200,
        headers: { 'content-type': 'image/png+xml' },
      });
    expect(await resolveShortMediaLink('https://drrop.cc/v/Poly1', polyglotImgFetch)).toMatchObject({
      status: 'external_only',
      reason: 'no_image',
    });

    // 6. Credentialed URLs rejected by allowlistedShortMediaReferer, and drrop.cc/oktw.cc boilerplate titles stripped.
    expect(allowlistedShortMediaReferer('https://user:pass@cdn.drrop.cc/uploads/a.jpg')).toBeNull();
    expect(allowlistedShortMediaReferer('https://cdn.drrop.cc/uploads/a.jpg')).toBe('https://drrop.cc/');
    expect(
      extractShortMediaFromHtml(
        '<html><head><title>drrop.cc 縮網址</title></head><body><img src="https://cdn.drrop.cc/uploads/a.jpg" /></body></html>',
        'https://drrop.cc/v/AbCd123',
      ).title,
    ).toBeUndefined();
    expect(
      extractShortMediaFromHtml(
        '<html><head><title>oktw.cc 短網址</title></head><body><img src="https://i.oktw.cc/uploads/a.jpg" /></body></html>',
        'https://oktw.cc/OkDemo1',
      ).title,
    ).toBeUndefined();
  });

  it('supports liurl.cc & urlo.cc and unlocks lurl.cc script cookies, POST Set-Cookie reloads, and pages with static wrong-password modals', async () => {
    // 1. liurl.cc & urlo.cc allowlisted Referer + generic title stripping.
    expect(allowlistedShortMediaReferer('https://cdn.liurl.cc/uploads/pic.jpg')).toBe('https://liurl.cc/');
    expect(allowlistedShortMediaReferer('https://cdn.urlo.cc/uploads/pic.jpg')).toBe('https://urlo.cc/');
    expect(
      extractShortMediaFromHtml(
        '<html><head><title>liurl.cc 縮網址</title></head><body><img src="https://cdn.liurl.cc/uploads/a.jpg" /></body></html>',
        'https://liurl.cc/LiDemo1',
      ).title,
    ).toBeUndefined();
    expect(
      extractShortMediaFromHtml(
        '<html><head><title>urlo.cc 短網址</title></head><body><img src="https://cdn.urlo.cc/uploads/a.jpg" /></body></html>',
        'https://urlo.cc/UrlDemo1',
      ).title,
    ).toBeUndefined();

    // 2. extractUploadDateMmdd skips both leading and trailing expiry dates and picks the real upload date.
    expect(
      extractUploadDateMmdd(
        '<div>有效期限：2026-12-30</div><div>2026-12-25 14:20</div>',
      ),
    ).toBe('1225');
    expect(
      extractUploadDateMmdd(
        '<div>2026-12-30 到期</div><div>2026-12-25 14:20</div>',
      ),
    ).toBe('1225');

    // 3. lurl.cc with a script-declared custom cookie name (`document.cookie = "custom_pwd_key=" + val`) unlocks via date password
    //    without clobbering server-issued session cookies or static UI cookies!
    const scriptCookieFetch: WebFetch = async (_url, init) => {
      const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '');
      if (cookie.includes('custom_pwd_key=1225') && cookie.includes('app_sess=keep_me')) {
        return new Response(
          `<html>
            <head><link rel="preload" as="image" href="https://img1.lurl.cc/uploads/unlocked-pic.jpg" /></head>
            <body>
              <div class="modal">密碼錯誤</div>
              <img src="https://img1.lurl.cc/uploads/unlocked-pic.jpg" />
            </body>
          </html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response(
        `<html>
          <body>
            <span class="login_span">2026-12-25 10:00</span>
            <div class="modal">密碼錯誤</div>
            <input type="password" id="password" />
            <script>
              document.cookie = "notice_seen=1; path=/";
              document.cookie = "app_sess=" + "ignored";
              function unlock(v){ document.cookie = "custom_pwd_key=" + v + "; path=/"; location.reload(); }
            </script>
          </body>
        </html>`,
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'app_sess=keep_me; Path=/' },
        },
      );
    };
    const resCookie = await resolveShortMediaLink('https://lurl.cc/AbCd1', scriptCookieFetch);
    expect(resCookie).toMatchObject({
      status: 'ok',
      host: 'lurl.cc',
      unlockedWith: '1225',
      images: ['https://img1.lurl.cc/uploads/unlocked-pic.jpg'],
    });

    // 4. lurl.cc where cookie-GET returns wrong-password text, POST returns 200 OK + Set-Cookie + location.reload(),
    //    and follow-up GET with the new session cookie reveals the uploaded photo!
    const postReloadFetch: WebFetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '');
      if (method === 'POST') {
        const body = String(init?.body ?? '');
        if (body.includes('password=1225')) {
          return new Response('<script>location.reload();</script>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'set-cookie': 'unlock_sess=granted_1225; Path=/',
            },
          });
        }
        return new Response('<p>密碼錯誤</p>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (cookie.includes('unlock_sess=granted_1225')) {
        return new Response(
          '<html><body><img src="https://img2.lurl.cc/uploads/after-reload.jpg" /></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (cookie.includes('psc_Post1=')) {
        return new Response(
          '<html><body><p>密碼錯誤</p><form method="post"><input type="password" name="password" /><button type="submit" name="go" value="1">Unlock</button></form></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response(
        '<html><body><span class="login_span">2026-12-25</span><form method="post"><input type="password" name="password" /><button type="submit" name="go" value="1">Unlock</button></form></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    };
    const resPostReload = await resolveShortMediaLink('https://lurl.cc/Post1', postReloadFetch);
    expect(resPostReload).toMatchObject({
      status: 'ok',
      host: 'lurl.cc',
      unlockedWith: '1225',
      images: ['https://img2.lurl.cc/uploads/after-reload.jpg'],
    });
  });
});
