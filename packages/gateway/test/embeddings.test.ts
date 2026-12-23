import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDemoAdapter,
  createOpenAiCompatibleAdapter,
  parseOpenAiEmbeddingRequest,
  toOpenAiEmbeddingResponse,
} from '../src/index.ts';
import { emptyUsage } from '@muxai/contracts';
import type { ProviderAdapter } from '@muxai/contracts';
import { startMockUpstream } from './mock-upstream.ts';
import type { MockUpstream } from './mock-upstream.ts';

const context = (baseUrl: string) => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl,
  upstreamModel: 'vendor-embed',
  credentials: { apiKey: 'k' },
  options: {},
  timeoutMs: 2_000,
  requestId: 'req',
});
async function embed(
  adapter: ProviderAdapter,
  input: string[],
  baseUrl = 'demo://local',
  dimensions?: number,
) {
  if (!adapter.embed) throw new Error('no embed');
  return adapter.embed(
    { model: 'm', input, ...(dimensions ? { dimensions } : {}) },
    context(baseUrl),
  );
}
const dot = (a: number[] = [], b: number[] = []) =>
  a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);

describe('dialect', () => {
  it('parses strings and batches and rejects token arrays', () => {
    expect(parseOpenAiEmbeddingRequest({ model: 'm', input: 'a', user: 'u' })).toEqual({
      request: { model: 'm', input: ['a'] },
      encoding: 'float',
      ignoredParameters: ['user'],
    });
    expect(
      parseOpenAiEmbeddingRequest({
        model: 'm',
        input: ['a', 'b'],
        dimensions: 8,
        encoding_format: 'base64',
      }),
    ).toMatchObject({ request: { input: ['a', 'b'], dimensions: 8 }, encoding: 'base64' });
    for (const input of [[1, 2], [[1, 2]], [], '', ['a', '']]) {
      expect(() => parseOpenAiEmbeddingRequest({ model: 'm', input })).toThrow(
        expect.objectContaining({ code: 'invalid_request' }),
      );
    }
  });

  it('writes the documented envelope, base64 as little-endian float32', () => {
    const usage = { ...emptyUsage('provider'), inputTokens: 5 };
    expect(toOpenAiEmbeddingResponse('m', [[0.5, -1]], usage, 'float')).toEqual({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.5, -1] }],
      model: 'm',
      usage: { prompt_tokens: 5, total_tokens: 5 },
    });
    const [item] = toOpenAiEmbeddingResponse('m', [[0.5, -1]], usage, 'base64').data as {
      embedding: string;
    }[];
    const bytes = Buffer.from(item?.embedding ?? '', 'base64');
    expect([bytes.readFloatLE(0), bytes.readFloatLE(4)]).toEqual([0.5, -1]);
  });
});

describe('demo vectors', () => {
  const demo = createDemoAdapter();
  it('are deterministic, normalized and closer for related texts', async () => {
    const texts = [
      'refund policy for customers',
      'customers ask about the refund policy',
      'weather in Tabriz',
      '...',
    ];
    const { embeddings, usage } = await embed(demo, texts);
    expect((await embed(demo, texts)).embeddings).toEqual(embeddings);
    for (const vector of embeddings) {
      expect(vector).toHaveLength(256);
      expect(dot(vector, vector)).toBeCloseTo(1, 6);
    }
    expect(dot(embeddings[0], embeddings[1])).toBeGreaterThan(
      dot(embeddings[0], embeddings[2]) + 0.3,
    );
    expect(usage.source).toBe('provider');
    expect(usage.inputTokens).toBeGreaterThan(0);
    expect((await embed(demo, ['a'], undefined, 64)).embeddings[0]).toHaveLength(64);
  });

  it('match Persian text typed with Arabic letters', async () => {
    const { embeddings } = await embed(demo, [
      '\u06A9\u062A\u0627\u0628\u06CC',
      '\u0643\u062A\u0627\u0628\u064A',
    ]);
    expect(dot(embeddings[0], embeddings[1])).toBeCloseTo(1, 6);
  });
});

describe('OpenAI-compatible upstream', () => {
  let upstream: MockUpstream;
  const adapter = createOpenAiCompatibleAdapter({ mode: 'demo' });
  beforeAll(async () => {
    upstream = await startMockUpstream();
  });
  afterAll(() => upstream.close());

  it('sends the documented request and orders vectors by index', async () => {
    upstream.enqueue({
      json: {
        object: 'list',
        data: [
          { object: 'embedding', index: 1, embedding: [0, 1] },
          { object: 'embedding', index: 0, embedding: [1, 0] },
        ],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      },
    });
    const result = await embed(adapter, ['a', 'b'], upstream.baseUrl, 2);
    expect(result.embeddings).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 0, source: 'provider' });
    expect(upstream.requests.at(-1)).toMatchObject({
      body: { model: 'vendor-embed', input: ['a', 'b'], encoding_format: 'float', dimensions: 2 },
    });
  });

  it('rejects an incomplete answer', async () => {
    upstream.enqueue({ json: { data: [{ index: 0, embedding: [1] }] } });
    await expect(embed(adapter, ['a', 'b'], upstream.baseUrl)).rejects.toMatchObject({
      code: 'upstream_error',
    });
  });
});
