import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from '../security-headers.ts';
import nextConfig from '../next.config.ts';
import { NextRequest } from 'next/server';
import proxy, { config as proxyConfig } from '../src/proxy.ts';
import { API_URL } from '../src/lib/api/url.ts';

describe('security headers', () => {
  it('are set on every path', async () => {
    const [rule] = await nextConfig.headers!();
    expect(rule!.source).toBe('/:path*');
    const headers = Object.fromEntries(rule!.headers.map((h) => [h.key, h.value]));
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Permissions-Policy']).toBe('camera=(), microphone=(), geolocation=()');

    const csp = new Map(headers['Content-Security-Policy']!.split('; ').map((d) => [d.split(' ')[0]!, d.split(' ').slice(1)]));
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    // Stricter than before: no inline script without a page's nonce.
    expect(csp.get('script-src')).toEqual(["'self'"]);
    const api = new URL(API_URL).origin;
    for (const directive of ['connect-src', 'img-src', 'media-src']) expect(csp.get(directive)).toContain(api);
    expect(headers['Content-Security-Policy']).not.toContain('*');
  });

  it('lets a page run only scripts that carry its nonce', () => {
    const script = contentSecurityPolicy('abc', false).split('; ').find((d) => d.startsWith('script-src '));
    expect(script).toBe("script-src 'self' 'nonce-abc' 'strict-dynamic'");
  });

  it('gives every page a nonce, missing dotted paths included, and leaves assets alone', () => {
    const matches = (path: string) => new RegExp(`^${proxyConfig.matcher[0]}$`).test(path);
    for (const path of ['/', '/fa/overview', '/nope.txt', '/fa/a/b.png']) expect(matches(path)).toBe(true);
    for (const path of ['/_next/static/chunks/a.js', '/icon.svg']) expect(matches(path)).toBe(false);
  });

  it('answers a missing dotted path with 404 and keeps the policy on real pages', () => {
    for (const path of ['/x.txt', '/favicon.ico', '/foo.png', '/fa/a/b.png']) {
      expect(proxy(new NextRequest(`http://127.0.0.1:3100${path}`)).status).toBe(404);
    }
    const page = proxy(new NextRequest('http://127.0.0.1:3100/fa/overview'));
    expect(page.status).not.toBe(404);
    expect(page.headers.get('content-security-policy')).toMatch(/script-src [^;]*'nonce-/);
  });
});
