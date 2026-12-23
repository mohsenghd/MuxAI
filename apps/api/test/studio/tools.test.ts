import { describe, expect, it } from 'vitest';
import { calculate } from '../../src/domains/studio/calculator.ts';
import { CHUNK_CHARS, chunkPages } from '../../src/domains/studio/chunking.ts';

describe('calculator', () => {
  it('follows precedence and accepts Persian digits', () => {
    expect(calculate('2 + 3 * (4 - 1)')).toBe(11);
    expect(calculate('2^3^2')).toBe(512);
    expect(calculate('-۴ × ۵')).toBe(-20);
    expect(calculate('0.1+0.2')).toBe(0.3);
  });

  it('refuses anything that is not arithmetic', () => {
    for (const bad of ['process.exit()', '1;2', '2+', '(1', '1/0', 'a', '('.repeat(100), '1'.repeat(600)]) {
      expect(() => calculate(bad), bad).toThrow();
    }
  });
});

describe('chunking', () => {
  it('splits long pages into bounded, overlapping passages that keep their page', () => {
    const page = Array.from({ length: 200 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const passages = chunkPages(['', page], true);
    expect(passages.length).toBeGreaterThan(3);
    expect(passages.every((p) => p.text.length <= CHUNK_CHARS && p.page === 2)).toBe(true);
    for (let i = 0; i < 200; i += 1) expect(passages.some((p) => p.text.includes(`number ${i} is here.`))).toBe(true);
  });

  it('gives nothing for a page without text', () => {
    expect(chunkPages(['   '], false)).toEqual([]);
  });
});
