import { describe, expect, it } from 'vitest';
import {
  approximateInputTokens,
  estimateInputTokens,
  TokenCounter,
  approximateTokens,
} from '../src/index.ts';
import { request } from './helpers.ts';

describe('token estimation', () => {
  it('reserves more than the typical size for every script', () => {
    for (const text of [
      'The quick brown fox jumps over the lazy dog.',
      'سلام، حال شما چطور است؟',
      '你好世界',
      '{"a":[1,2,3]}',
      '🙂🙂',
    ]) {
      expect(estimateInputTokens(request(text)), text).toBeGreaterThan(
        approximateInputTokens(request(text)),
      );
    }
  });

  it('counts tools, schemas and images', () => {
    const base = estimateInputTokens(request('x'));
    expect(
      estimateInputTokens(request('x', { tools: [{ name: 't', parameters: { type: 'object' } }] })),
    ).toBeGreaterThan(base);
    expect(
      estimateInputTokens(
        request('x', { responseFormat: { type: 'json_schema', schema: { type: 'object' } } }),
      ),
    ).toBeGreaterThan(base);
    expect(
      estimateInputTokens(
        request('x', {
          messages: [{ role: 'user', content: [{ type: 'image', url: 'https://e.com/a' }] }],
        }),
      ),
    ).toBeGreaterThan(2_000);
  });

  it('is independent of chunk boundaries', () => {
    const counter = new TokenCounter();
    for (const char of 'Hello world, سلام') counter.add(char);
    expect(counter.tokens).toBe(approximateTokens('Hello world, سلام'));
  });
});
