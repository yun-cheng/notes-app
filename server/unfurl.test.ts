import { describe, expect, it } from 'vitest';
import { htmlToReadableMarkdown, isPublicWebUrl, parsePreview } from './unfurl';
import { setup } from './testHarness';

describe('which addresses can be previewed', () => {
  it('takes public web addresses', () => {
    expect(isPublicWebUrl('https://example.com/a?b=1')).toBe(true);
    expect(isPublicWebUrl('http://93.184.216.34/')).toBe(true);
    expect(isPublicWebUrl('https://[2606:2800:220:1:248:1893:25c8:1946]/')).toBe(true);
    expect(isPublicWebUrl('https://[2001:4860:4860::8888]/')).toBe(true);
  });
  it('refuses this machine, private networks and odd forms', () => {
    for (const url of [
      'http://localhost:8788/api/me',
      'http://localhost./',
      'http://metadata.goog/computeMetadata/v1/',
      'http://127.0.0.1/',
      'http://10.0.0.5/',
      'http://192.168.1.1/',
      'http://172.20.0.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://198.18.0.1/',
      'http://192.0.2.1/',
      'http://198.51.100.1/',
      'http://203.0.113.1/',
      'http://192.0.0.1/',
      'http://192.88.99.1/',
      'http://[::1]/',
      'http://[::]/',
      'http://[0:0:1::1]/',
      'http://[0:ffff::127.0.0.1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://[fec0::1]/',
      'http://[fe00::1]/',
      'http://[ff02::1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[2001:db8::1]/',
      'http://[2001:0:4136:e378::1]/',
      'http://[2002:7f00:1::1]/',
      'http://[3fff::1]/',
      'http://printer.local/',
      'http://printer.local./',
      'http://host.localdomain/',
      'http://wiki.corp/',
      'http://app.intranet/',
      'http://db.private/',
      'http://intranet/',
      'https://user:pw@example.com/',
      'https://example.com:8443/',
      'https://example.com:80/',
      'http://example.com:443/',
      'ftp://example.com/',
      'javascript:alert(1)',
    ]) {
      expect(isPublicWebUrl(url), url).toBe(false);
    }
  });
});

describe('readable markdown extraction hardening', () => {
  it('avoids double entity decoding, NUL sentinel forgery, credential URLs, and fence breakouts', () => {
    const html = `
      <p><a href="https://example.com/?x=a&amp;#41;[spoof](https://evil.test">Safe Link</a></p>
      <p><a href="https://user:secret@example.com/path">Cred Link</a></p>
      <p>Before &#0;CODEBLOCK_0&#0; \u0000LINK_0\u0000 after</p>
      <pre>const a = "\`\`\`";\nconst b = "~~~";</pre>
    `;
    const md = htmlToReadableMarkdown(html, 'https://example.com/');
    expect(md).toContain('[Safe Link](https://example.com/?x=a&#41;[spoof]%28https://evil.test)');
    expect(md).not.toContain('user:secret');
    expect(md).toContain('Cred Link');
    expect(md).not.toContain('\u0000');
    expect(md).toContain('````\nconst a = "```";\nconst b = "~~~";\n````');

    // Turkish dotted İ (\u0130) expands from 1 to 2 UTF-16 code units under String.prototype.toLowerCase();
    // ASCII-only lowercasing must keep HTML slice offsets aligned.
    const turkish = '<p>İstanbul <a href="https://example.com/tr">Link</a></p><script>alert(1)</script><p>After</p>';
    const trMd = htmlToReadableMarkdown(turkish, 'https://example.com/');
    expect(trMd).toContain('İstanbul [Link](https://example.com/tr)');
    expect(trMd).toContain('After');
    expect(trMd).not.toContain('alert');
  });

  it('handles adversarial unclosed tags in linear time without ReDoS', () => {
    const evil = '<meta '.repeat(5000) + '<a href="x">'.repeat(5000) + '<b>'.repeat(5000) + '<!--'.repeat(5000) + '<p>OK</p>';
    const t0 = Date.now();
    parsePreview(evil, 'https://example.com/');
    const md = htmlToReadableMarkdown(evil, 'https://example.com/');
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(md).not.toContain('\u0000');
  });
});

describe('reading a page for its preview', () => {
  it('prefers Open Graph tags, in any attribute order', () => {
    const html = `<html><head><title>Plain title</title>
      <meta content="Big &amp; bold" property="og:title">
      <meta name="description" content="  A page
        about things. ">
      <meta property='og:image' content='/img/card.png'>
      <meta property="og:site_name" content="Example">`;
    expect(parsePreview(html, 'https://example.com/post/1')).toEqual({
      url: 'https://example.com/post/1',
      title: 'Big & bold',
      description: 'A page about things.',
      image: 'https://example.com/img/card.png',
      site: 'Example',
    });
  });
  it('falls back to the title tag, drops non-https or private-network images, and tolerates out-of-range numeric entities', () => {
    const preview = parsePreview('<title>Only &#39;this&#39; &#99999999; &#x110000;</title><meta property="og:image" content="http://insecure.example/x.png">', 'https://a.example/');
    expect(preview).toEqual({ url: 'https://a.example/', title: "Only 'this' &#99999999; &#x110000;", description: undefined, image: undefined, site: undefined });
    const priv = parsePreview('<meta property="og:title" content="Sneaky"><meta property="og:image" content="https://192.168.1.1/pixel.png">', 'https://a.example/');
    expect(priv.image).toBeUndefined();
  });
});

describe('the preview route', () => {
  const page = (html: string, headers: Record<string, string> = {}) => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

  it('needs a session, and refuses private addresses', async () => {
    const { call, signIn } = setup({ webFetch: async () => page('') });
    expect((await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://example.com' }) })).status).toBe(401);
    const { cookie } = await signIn('ann');
    expect((await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'http://localhost:8788/' }) }, cookie)).status).toBe(400);
  });

  it('follows redirects to public pages only', async () => {
    const asked: string[] = [];
    const webFetch = async (url: string) => {
      asked.push(url);
      if (url === 'https://short.example/x') return new Response(null, { status: 301, headers: { location: 'https://long.example/article' } });
      if (url === 'https://long.example/article') return page('<meta property="og:title" content="The article">');
      if (url === 'https://evil.example/') return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
      throw new Error(`unexpected ${url}`);
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    const res = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://short.example/x' }) }, cookie);
    expect(await res.json()).toMatchObject({ url: 'https://short.example/x', title: 'The article' });

    const blocked = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://evil.example/' }) }, cookie);
    expect(await blocked.json()).toEqual({ url: 'https://evil.example/' });
    expect(asked).not.toContain('http://169.254.169.254/');
  });

  it('gives just the address for a post that leads to a sign-in page', async () => {
    const login = '<meta property="og:title" content="Threads &#x2022; Log in"><meta property="og:image" content="https://cdn.example/logo.webp">';
    const webFetch = async (url: string) => {
      if (url === 'https://www.threads.net/@a/post/Gone') return new Response(null, { status: 302, headers: { location: 'https://www.threads.com/?error=invalid_post' } });
      if (url === 'https://www.threads.com/@a/post/Shown') return page('<meta property="og:title" content="A (@a) on Threads">');
      return page(url === 'https://www.threads.com/?error=invalid_post' ? login.replace('Log in', 'Welcome') : login);
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    const ask = async (url: string) => (await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url }) }, cookie)).json();
    expect(await ask('https://www.threads.net/@a/post/Gone')).toEqual({ url: 'https://www.threads.net/@a/post/Gone' });
    expect(await ask('https://www.threads.com/@a/post/Private')).toEqual({ url: 'https://www.threads.com/@a/post/Private' });
    expect(await ask('https://www.threads.com/@a/post/Shown')).toMatchObject({ title: 'A (@a) on Threads' });
  });

  it('gives just the address for pages that aren’t HTML or can’t be reached', async () => {
    const webFetch = async (url: string) => {
      if (url.endsWith('.pdf')) return new Response('%PDF', { headers: { 'content-type': 'application/pdf' } });
      throw new TypeError('network down');
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    for (const url of ['https://a.example/file.pdf', 'https://down.example/']) {
      const res = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url }) }, cookie);
      expect(await res.json()).toEqual({ url });
    }
  });

  it('does not cache transient fetch failures in the edge cache', async () => {
    const store = new Map<string, Response>();
    const prevCaches = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = {
      default: {
        match: async (req: Request) => store.get(req.url)?.clone(),
        put: async (req: Request, res: Response) => void store.set(req.url, res.clone()),
      },
    };
    try {
      let attempt = 0;
      const webFetch = async () => {
        attempt++;
        if (attempt === 1) throw new TypeError('temporary timeout');
        if (attempt === 2) return new Response('busy', { status: 503 });
        return page('<title>Recovered</title>');
      };
      const { call, signIn } = setup({ webFetch });
      const { cookie } = await signIn('ann');
      const first = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://flaky.example/' }) }, cookie);
      expect(await first.json()).toEqual({ url: 'https://flaky.example/' });
      expect(store.size).toBe(0);
      const second = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://flaky.example/' }) }, cookie);
      expect(await second.json()).toEqual({ url: 'https://flaky.example/' });
      expect(store.size).toBe(0);
      const third = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://flaky.example/' }) }, cookie);
      expect(await third.json()).toMatchObject({ url: 'https://flaky.example/', title: 'Recovered' });
      expect(store.size).toBe(1);
    } finally {
      (globalThis as { caches?: unknown }).caches = prevCaches;
    }
  });
});

describe('fetching a pasted picture', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const fetchImage = (call: ReturnType<typeof setup>['call'], cookie: string, url: string) =>
    call('/api/fetch-image', { method: 'POST', body: JSON.stringify({ url }) }, cookie);

  it('needs a session, and refuses private addresses', async () => {
    const { call, signIn } = setup({ webFetch: async () => new Response(png, { headers: { 'content-type': 'image/png' } }) });
    expect((await call('/api/fetch-image', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/a.png' }) })).status).toBe(401);
    const { cookie } = await signIn('ann');
    expect((await fetchImage(call, cookie, 'http://192.168.1.1/a.png')).status).toBe(400);
  });

  it('gives back the picture, following redirects to public addresses only', async () => {
    const webFetch = async (url: string) => {
      if (url === 'https://cdn.example/short') return new Response(null, { status: 302, headers: { location: '/real.png' } });
      if (url === 'https://cdn.example/real.png') return new Response(png, { headers: { 'content-type': 'image/png; charset=binary' } });
      if (url === 'https://evil.example/') return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
      throw new Error(`unexpected ${url}`);
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    const res = await fetchImage(call, cookie, 'https://cdn.example/short');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect((await fetchImage(call, cookie, 'https://evil.example/')).status).toBe(422);
  });

  it('refuses what isn’t a picture it can keep, one too large, and one it can’t reach', async () => {
    const webFetch = async (url: string) => {
      if (url.endsWith('.svg')) return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      if (url.endsWith('.html')) return new Response('<p>', { headers: { 'content-type': 'text/html' } });
      if (url.endsWith('big.jpg')) return new Response(new Uint8Array(10 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } });
      throw new TypeError('network down');
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    expect((await fetchImage(call, cookie, 'https://a.example/x.svg')).status).toBe(422);
    expect((await fetchImage(call, cookie, 'https://a.example/x.html')).status).toBe(422);
    expect((await fetchImage(call, cookie, 'https://a.example/big.jpg')).status).toBe(413);
    expect((await fetchImage(call, cookie, 'https://down.example/x.png')).status).toBe(502);
  });

  it('fast-rejects oversized content-length before reading body', async () => {
    let readCalled = false;
    let cancelled = false;
    const body = new ReadableStream(
      {
        pull() {
          readCalled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const webFetch = async () =>
      new Response(body, { headers: { 'content-type': 'image/png', 'content-length': String(11 * 1024 * 1024) } });
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');
    expect((await fetchImage(call, cookie, 'https://a.example/huge.png')).status).toBe(413);
    expect(readCalled).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('never fetches short-media share pages or destructive/management URLs via /unfurl, /clip-url, or /fetch-image', async () => {
    const fetched: string[] = [];
    const webFetch = async (url: string) => {
      fetched.push(url);
      if (url === 'https://redir.example/img.jpg') {
        return new Response(null, { status: 302, headers: { location: 'https://drrop.cc/d/VictimToken' } });
      }
      throw new Error(`must never fetch ${url}`);
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');

    // /unfurl short-circuits without any outbound network call for delete links and short-media share pages.
    for (const blocked of [
      'https://drrop.cc/d/SecretDelete123',
      'https://drrop.cc./d/SecretDelete123',
      'https://drrop.cc/v/AbCd123',
      'https://oktw.cc/manage/Secret1',
      'https://oktw.cc/OkDemo1',
    ]) {
      const r = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: blocked }) }, cookie);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ url: blocked });
    }
    expect(fetched).toEqual([]);

    // /clip-url and /fetch-image reject destructive short-media URLs with 400 before fetching.
    const clipDel = await call(
      '/api/clip-url',
      { method: 'POST', body: JSON.stringify({ url: 'https://drrop.cc/d/SecretDelete123' }) },
      cookie,
    );
    expect(clipDel.status).toBe(400);
    expect((await fetchImage(call, cookie, 'https://drrop.cc/d/SecretDelete123')).status).toBe(400);
    expect((await fetchImage(call, cookie, 'https://oktw.cc/manage/Secret1')).status).toBe(400);
    expect(fetched).toEqual([]);

    // Even a 302 redirect into drrop.cc/d/<token> is aborted inside fetchPublic before hitting drrop.cc.
    expect((await fetchImage(call, cookie, 'https://redir.example/img.jpg')).status).toBe(422);
    expect(fetched).toEqual(['https://redir.example/img.jpg']);
  });

  it('hardens /unfurl, /clip-url, /fetch-image, and parsePreview against obfuscated delete URLs, share-page redirects, +xml polyglots, and O(N^2) meta DoS', async () => {
    const fetched: string[] = [];
    const webFetch = async (url: string) => {
      fetched.push(url);
      if (url === 'https://redir.example/to-share') {
        return new Response(null, { status: 302, headers: { location: 'https://drrop.cc/v/OneTimeView' } });
      }
      if (url === 'https://redir.example/to-obf-del') {
        return new Response(null, { status: 302, headers: { location: 'https://drrop.cc/%64/VictimTok%ZZ' } });
      }
      if (url === 'https://polyglot.example/pic.png') {
        return new Response('<script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script>', {
          headers: { 'content-type': 'image/png+xml' },
        });
      }
      if (url === 'https://good.example/pic.png') {
        return new Response(png, { headers: { 'content-type': 'image/png; charset=binary' } });
      }
      throw new Error(`must never fetch ${url}`);
    };
    const { call, signIn } = setup({ webFetch });
    const { cookie } = await signIn('ann');

    // 1. Obfuscated delete URLs (malformed %ZZ, double-encoded, matrix params, encoded query, valueless flag) rejected before outbound fetch.
    const obfDeletes = [
      'https://drrop.cc/%64/tok%ZZ',
      'https://drrop.cc/%2564/tok',
      'https://drrop.cc/d;x=1/tok',
      'https://drrop.cc/v/AbCd123?%61ction=delete',
      'https://oktw.cc/OkDemo1?delete',
      'https://oktw.cc/delete.php?id=1',
    ];
    for (const bad of obfDeletes) {
      expect((await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: bad }) }, cookie)).status).toBe(200);
      expect((await call('/api/clip-url', { method: 'POST', body: JSON.stringify({ url: bad }) }, cookie)).status).toBe(400);
      expect((await fetchImage(call, cookie, bad)).status).toBe(400);
    }
    expect(fetched).toEqual([]);

    // 2. /unfurl refuses 302 redirects into short-media share pages (e.g. burn-after-reading drrop.cc/v/...) or obfuscated delete URLs.
    const rShare = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://redir.example/to-share' }) }, cookie);
    expect(await rShare.json()).toEqual({ url: 'https://redir.example/to-share' });
    const rDel = await call('/api/unfurl', { method: 'POST', body: JSON.stringify({ url: 'https://redir.example/to-obf-del' }) }, cookie);
    expect(await rDel.json()).toEqual({ url: 'https://redir.example/to-obf-del' });
    expect(fetched).toEqual(['https://redir.example/to-share', 'https://redir.example/to-obf-del']);

    // 3. parsePreview strips destructive, share-page, and default-suppressed short-media og:image traps while keeping allowed CDN images.
    expect(
      parsePreview('<meta property="og:image" content="https://drrop.cc/d/VictimToken">', 'https://evil.example/').image,
    ).toBeUndefined();
    expect(
      parsePreview('<meta property="og:image" content="https://drrop.cc/%64/Victim%ZZ">', 'https://evil.example/').image,
    ).toBeUndefined();
    expect(
      parsePreview('<meta property="og:image" content="https://drrop.cc/v/OneTimeView">', 'https://evil.example/').image,
    ).toBeUndefined();
    expect(
      parsePreview('<meta property="og:image" content="https://cdn.drrop.cc/uploads/safe.jpg">', 'https://evil.example/').image,
    ).toBeUndefined();
    expect(
      parsePreview('<meta property="og:image" content="https://i.meee.com.tw/SafePic1.jpg">', 'https://evil.example/').image,
    ).toBe('https://i.meee.com.tw/SafePic1.jpg');
    expect(
      parsePreview('<meta property="og:image" content="https://cdn.example.com/uploads/safe.jpg">', 'https://evil.example/').image,
    ).toBe('https://cdn.example.com/uploads/safe.jpg');

    // 4. /fetch-image rejects image/png+xml polyglots and emits sandbox CSP + canonical content-type for real images.
    expect((await fetchImage(call, cookie, 'https://polyglot.example/pic.png')).status).toBe(422);
    const okImg = await fetchImage(call, cookie, 'https://good.example/pic.png');
    expect(okImg.status).toBe(200);
    expect(okImg.headers.get('content-type')).toBe('image/png');
    expect(okImg.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

    // 5. parsePreview handles 200 KB attribute-less <meta aaaa...> in linear time without quadratic backtracking.
    const dosHtml = `<meta ${'a'.repeat(200_000)}><title>Fast</title>`;
    const t0 = Date.now();
    const parsed = parsePreview(dosHtml, 'https://example.com/');
    expect(Date.now() - t0).toBeLessThan(500);
    expect(parsed.title).toBe('Fast');
  });
});
