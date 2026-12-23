/** Where the API is. Fixed at build time; next.config.ts reads it for the Content-Security-Policy. */
export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
