import { describe, expect, it } from 'vitest';
import type { CanonicalMessage } from '@muxai/contracts';
import { fitToContext } from '../../src/domains/studio/context-budget.ts';

const model = { id: 'm', contextWindow: 2_000, maxOutputTokens: 500 };
const system: CanonicalMessage[] = [{ role: 'system', content: 'Be brief.' }];
/** A little under 400 tokens: three turns fit the 1200 left for history, four do not. */
const long = (role: 'user' | 'assistant', mark: string): CanonicalMessage => ({
  role,
  content: `${mark} ${'word '.repeat(300)}`,
});

describe('context budget', () => {
  it('sends everything that fits', () => {
    const turns: CanonicalMessage[] = [{ role: 'user', content: 'hi' }];
    expect(fitToContext(model, system, turns)).toEqual({
      messages: [...system, ...turns],
      maxOutputTokens: 500,
      omitted: 0,
    });
  });

  it('drops the oldest turns first and keeps the instructions and the latest question', () => {
    const turns = [long('user', 'q1'), long('assistant', 'a1'), long('user', 'q2'), long('assistant', 'a2'), long('user', 'q3')];
    const fitted = fitToContext(model, system, turns);
    expect(fitted.omitted).toBe(2);
    expect(fitted.messages).toEqual([system[0], ...turns.slice(2)]);
  });

  it('never opens the kept history with an answer', () => {
    const turns: CanonicalMessage[] = [
      long('user', 'q1'),
      { role: 'assistant', content: 'short' },
      long('user', 'q2'),
      long('assistant', 'a2'),
      long('user', 'q3'),
    ];
    expect(fitToContext(model, system, turns).messages[1]).toBe(turns[2]);
  });

  it('refuses a latest turn that cannot fit at all', () => {
    const huge: CanonicalMessage = { role: 'user', content: 'word '.repeat(4_000) };
    expect(() => fitToContext(model, system, [long('user', 'q1'), huge])).toThrowError(/too long/);
  });
});
