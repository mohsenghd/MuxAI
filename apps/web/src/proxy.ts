import { NextRequest } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { LOCALE_COOKIE, routing } from './i18n/routing.ts';

const handle = createMiddleware(routing);

export default function proxy(request: NextRequest) {
  // Persian is the default language: without a saved choice the browser language is ignored.
  if (!request.cookies.has(LOCALE_COOKIE)) {
    const headers = new Headers(request.headers);
    headers.delete('accept-language');
    return handle(new NextRequest(request.url, { headers, method: request.method }));
  }
  return handle(request);
}

export const config = { matcher: ['/((?!_next|.*\\..*).*)'] };
