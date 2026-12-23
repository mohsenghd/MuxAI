import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { contentSecurityPolicy } from '../security-headers.ts';
import { LOCALE_COOKIE, routing } from './i18n/routing.ts';

const handle = createMiddleware(routing);

export default function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const policy = contentSecurityPolicy(nonce);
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

// Paths with a dot are included: a missing "page.txt" must render per request too, or its 404 page
// would meet the policy without a nonce. Only build assets and the one static file are left out.
export const config = { matcher: ['/((?!_next/|icon\\.svg$).*)'] };
