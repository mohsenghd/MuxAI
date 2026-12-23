import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../messages', import.meta.url));

function keys(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k));
}

function load(locale: string) {
  return Object.fromEntries(
    readdirSync(`${root}/${locale}`)
      // studio.json belongs to the AI Studio owner and is checked there.
      .filter((f) => f.endsWith('.json') && f !== 'studio.json')
      .map((f) => [f, JSON.parse(readFileSync(`${root}/${locale}/${f}`, 'utf8')) as unknown]),
  );
}

describe('message catalogues', () => {
  it('have identical keys in Persian and English', () => {
    expect(keys(load('fa')).sort()).toEqual(keys(load('en')).sort());
  });
});
