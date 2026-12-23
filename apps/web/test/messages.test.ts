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

/** Source files that belong to this catalogue (the AI Studio checks its own). */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'studio' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * Every `t('key')` and `t(`prefix.${x}`)` in the source, resolved against the namespace of the
 * nearest `const t = useTranslations('ns')` above it.
 */
function usedKeys(code: string): { key: string; prefix: boolean }[] {
  const declarations = [...code.matchAll(/const (\w+) = useTranslations\((?:'([\w.]*)')?\)/g)];
  const names = [...new Set(declarations.map((d) => d[1]!))];
  if (names.length === 0) return [];
  const calls = new RegExp(`(?<![\\w.])(${names.join('|')})(?:\\.(?:has|rich|raw))?\\(\\s*(?:'([^']*)'|\`([^\`]*)\`)`, 'g');
  return [...code.matchAll(calls)].flatMap((call) => {
    const declared = declarations.findLast((d) => d[1] === call[1] && d.index < call.index);
    if (!declared) return [];
    const literal = call[2] ?? call[3]!;
    const [head = '', ...dynamic] = literal.split('${');
    // A template is checked up to its last fixed segment.
    const text = dynamic.length ? head.slice(0, head.lastIndexOf('.') + 1).replace(/\.$/, '') : head;
    const key = [declared[2], text].filter(Boolean).join('.');
    return [{ key, prefix: dynamic.length > 0 }];
  });
}

describe('message keys used by the app', () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const used = sources(src).flatMap((file) =>
    usedKeys(readFileSync(file, 'utf8')).map((use) => ({ ...use, file: file.slice(src.length) })),
  );

  it('are found by the scan', () => {
    expect(used.length).toBeGreaterThan(300);
  });

  it.each(['fa', 'en'])('all exist in %s', (locale) => {
    const catalogue = Object.fromEntries(Object.entries(load(locale)).map(([file, value]) => [file.replace('.json', ''), value]));
    const at = (key: string) =>
      key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalogue);
    const missing = used
      .filter(({ key, prefix }) => key && (prefix ? typeof at(key) !== 'object' : at(key) === undefined))
      .map(({ key, file }) => `${file}: ${key}`);
    expect(missing).toEqual([]);
  });
});
