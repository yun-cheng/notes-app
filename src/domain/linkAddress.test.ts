import { describe, expect, it } from 'vitest';
import { isLoginWall, sameLinkKey } from './linkAddress';

const POST = 'https://www.threads.com/@someone/post/DExample123';

describe('one link, however its address was shared', () => {
  it('leaves out the scheme, www, a trailing slash and what a share button adds, and knows a site’s old host', () => {
    const key = sameLinkKey(POST);
    expect(key).toBe('threads.com/@someone/post/DExample123');
    for (const url of ['https://www.threads.net/@someone/post/DExample123?xmt=AQF0abc&slof=1', 'http://threads.com/@someone/post/DExample123/?igshid=x&utm_source=share']) {
      expect(sameLinkKey(url), url).toBe(key);
    }
    expect(sameLinkKey('https://www.Example.com/a/')).toBe('example.com/a');
    expect(sameLinkKey('https://example.com/s?q=a%20b&flag&utm_medium=x')).toBe(sameLinkKey('https://example.com/s?q=a%20b&flag'));
    expect(sameLinkKey('javascript:alert(1)')).toBeNull();
  });

  it('keeps apart what may be another page', () => {
    for (const [a, b] of [
      ['https://example.com/watch?v=1', 'https://example.com/watch?v=2'],
      ['https://app.example/#/post/1', 'https://app.example/#/post/2'],
      ['https://example.org/wiki/X#History', 'https://example.org/wiki/X#Reception'],
      ['https://example.com/A', 'https://example.com/a'],
      ['https://www.com/', 'https://m.com/'],
    ]) {
      expect(sameLinkKey(a)).not.toBe(sameLinkKey(b));
    }
  });
});

describe('a sign-in page given instead of what was linked', () => {
  it('is known by where the link led', () => {
    expect(isLoginWall('https://www.threads.net/@someone/post/DExample123', 'https://www.threads.com/?error=invalid_post')).toBe(true);
    expect(isLoginWall('https://www.instagram.com/p/Example/', 'https://www.instagram.com/accounts/login/?next=%2Fp%2FExample%2F')).toBe(true);
    expect(isLoginWall('https://www.linkedin.com/posts/x', 'https://www.linkedin.com/authwall?trk=x')).toBe(true);
    expect(isLoginWall('https://x.com/a/status/1', 'https://x.com/i/flow/login?redirect_after_login=%2Fa')).toBe(true);
    expect(isLoginWall('https://git.example/team/repo', 'https://git.example/users/sign_in')).toBe(true);

    for (const [asked, got] of [
      [POST.replace('.com', '.net'), POST],
      ['https://short.example/a/b', 'https://shop.example/'],
      ['https://short.example/x', 'https://developers.example.com/identity/sign-in/web'],
      ['https://example.com/index.html', 'https://example.com/'],
      ['https://example.com/2024/05/post', 'https://example.com/?p=123'],
      ['https://example.com/login', 'https://example.com/signin'],
      ['https://example.com/blog/login-tips', 'https://example.com/blog/login-tips/'],
      ['https://git.example/org/login-old', 'https://git.example/org/login'],
      ['https://example.com/?p=55', 'https://example.com/blog/checkpoint'],
      ['not a link', 'https://example.com/'],
    ]) {
      expect(isLoginWall(asked, got), `${asked} -> ${got}`).toBe(false);
    }
  });

  it('is known by its title, on sites that do it', () => {
    for (const title of ['Threads • Log in', 'Login • Instagram', 'Log in | Facebook', 'Log in', 'Log into Facebook', 'Facebook – log in or sign up', 'Log in to X / X', '登入 Facebook', 'Instagram | 登入']) {
      expect(isLoginWall(POST, POST, title), title).toBe(true);
    }
    for (const title of [undefined, '', 'Someone (@someone) on Threads', 'How to log in to your router', 'Post-Login on Threads', 'Log into Facebook without a phone number, says a new guide']) {
      expect(isLoginWall(POST, POST, title), title).toBe(false);
    }
    const guide = 'https://docs.example.com/auth/start';
    for (const title of ['Login – Django documentation', 'Sign In - Song by Foo', 'Log in']) expect(isLoginWall(guide, guide, title), title).toBe(false);
  });
});
