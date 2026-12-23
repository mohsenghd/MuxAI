import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { hasLocale } from 'next-intl';
import { getRequestConfig } from 'next-intl/server';
import { routing } from './routing.ts';

/** Each file in messages/<locale>/ is one namespace named after the file. */
async function loadMessages(locale: string): Promise<Record<string, unknown>> {
  const dir = path.join(process.cwd(), 'messages', locale);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  const entries = await Promise.all(
    files.map(async (file) => [file.slice(0, -5), JSON.parse(await readFile(path.join(dir, file), 'utf8'))] as const),
  );
  return Object.fromEntries(entries);
}

export default getRequestConfig(async ({ requestLocale }) => {
  const requested = await requestLocale;
  const locale = hasLocale(routing.locales, requested) ? requested : routing.defaultLocale;
  return { locale, messages: await loadMessages(locale) };
});
