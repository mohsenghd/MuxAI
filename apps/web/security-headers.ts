import { API_URL } from './src/lib/api/url.ts';

/**
 * The Content-Security-Policy. With `nonce` (every page, set by src/proxy.ts) only scripts carrying
 * it run, plus what those load. Without it (assets and anything the proxy does not touch) no inline
 * script runs at all.
 *
 * The one relaxation is style-src 'unsafe-inline': React writes style attributes (bar widths), and
 * the toast and dialog libraries insert <style> elements that take no nonce from this app. A nonce
 * in style-src would switch 'unsafe-inline' off for all of them. Development adds 'unsafe-eval' for
 * React's debugging.
 */
export function contentSecurityPolicy(nonce?: string, dev = process.env.NODE_ENV === 'development') {
  // API_PUBLIC_URL is where the API says its download and media links are; normally the same origin.
  const api = [...new Set([API_URL, process.env.API_PUBLIC_URL].flatMap((url) => (url && URL.canParse(url) ? [new URL(url).origin] : [])))];
  const sources = (name: string, ...values: string[]) => [name, "'self'", ...values].join(' ');
  return [
    sources('default-src'),
    sources('script-src', ...(nonce ? [`'nonce-${nonce}'`, "'strict-dynamic'"] : []), ...(dev ? ["'unsafe-eval'"] : [])),
    sources('style-src', "'unsafe-inline'"),
    sources('connect-src', ...api),
    sources('img-src', ...api, 'data:', 'blob:'),
    sources('media-src', ...api, 'blob:'),
    sources('font-src', 'data:'),
    "object-src 'none'",
    "frame-ancestors 'none'",
    sources('base-uri'),
    sources('form-action'),
  ].join('; ');
}

/** Response headers of every page and asset; a page's CSP is replaced by the one with its nonce. */
export function securityHeaders(dev = process.env.NODE_ENV === 'development') {
  return [
    { key: 'Content-Security-Policy', value: contentSecurityPolicy(undefined, dev) },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  ];
}
