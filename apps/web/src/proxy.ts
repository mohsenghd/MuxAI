import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { contentSecurityPolicy } from '../security-headers.ts';
import { LOCALE_COOKIE, routing } from './i18n/routing.ts';

const handle = createMiddleware(routing);

export default function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const policy = contentSecurityPolicy(nonce);
  // No route has a dot in it, so such a path is a missing file and is answered as one. Plain text:
  // there is no script or style the policy could have to allow.
  if (/\.[^/]*$/.test(request.nextUrl.pathname)) {
    return new NextResponse('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': policy },
    });
  }
  const headers = new Headers(request.headers);
  // Persian is the default language: without a saved choice the browser language is ignored.
  if (!request.cookies.has(LOCALE_COOKIE)) headers.delete('accept-language');
  // Next reads the nonce for its own scripts from the request's policy; the layout reads x-nonce.
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', policy);
  const response = handle(new NextRequest(request.url, { headers, method: request.method }));
  response.headers.set('content-security-policy', policy);
  return response;
}

// Paths with a dot are included so that a missing one is answered here with 404 instead of by the
// static not-found page, whose scripts carry no nonce. Build assets and the icon are left out.
export const config = { matcher: ['/((?!_next/|icon\\.svg$).*)'] };
