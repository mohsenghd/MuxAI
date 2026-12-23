import { API_URL } from './src/lib/api/url.ts';

/**
 * Response headers of every page and asset.
 *
 * What the CSP does not do: inline scripts and styles are allowed. Next writes inline scripts into
 * the statically prerendered pages, and a nonce for them would force every page to render per
 * request. Scripts from other origins, eval, plugins, framing and foreign form targets are refused.
 */
export function securityHeaders(dev = process.env.NODE_ENV === 'development') {
  // API_PUBLIC_URL is where the API says its download and media links are; normally the same origin.
  const api = [...new Set([API_URL, process.env.API_PUBLIC_URL].flatMap((url) => (url && URL.canParse(url) ? [new URL(url).origin] : [])))];
  const sources = (name: string, ...values: string[]) => [name, "'self'", ...values].join(' ');
  const policy = [
    sources('default-src'),
    sources('script-src', "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])),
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
  return [
    { key: 'Content-Security-Policy', value: policy },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  ];
}
