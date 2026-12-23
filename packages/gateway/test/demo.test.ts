import type { CanonicalTool, UpstreamContext } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import {
  collectChat,
  createDemoAdapter,
  DEMO_MODELS,
  IMAGE_TOKENS_APPROXIMATE,
  withinMarginGuard,
} from '../src/index.ts';
import { drain, request, textOf } from './helpers.ts';

const adapter = createDemoAdapter();
const ctx = (extra: Partial<UpstreamContext> = {}): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: 'demo://local',
  upstreamModel: 'demo-large',
  credentials: {},
  options: {},
  timeoutMs: 1_000,
  requestId: 'req',
  ...extra,
});
const weather: CanonicalTool = {
  name: 'get_weather',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      days: { type: 'integer', minimum: 2 },
      unit: { enum: ['c', 'f'] },
    },
    required: ['query'],
  },
};

describe('demo provider', () => {
  it('is deterministic, chunked, labelled and reports usage', async () => {
    const first = await drain(adapter.chat(request('Hello there'), ctx()));
    const second = await drain(adapter.chat(request('Hello there'), ctx({ requestId: 'other' })));
    expect(second).toEqual(first);
    expect(first.filter((e) => e.type === 'text_delta').length).toBeGreaterThan(2);
    expect(textOf(first)).toContain('demo response');
    expect(textOf(first)).toContain('Hello there');
    const usage = first.find((e) => e.type === 'usage')?.usage;
    expect(usage).toMatchObject({ source: 'provider', requests: 1 });
    expect(usage?.outputTokens).toBe(Math.ceil(textOf(first).length / 4));
  });

  it('answers Persian prompts in Persian and still says it is a demo', async () => {
    expect(textOf(await drain(adapter.chat(request('سلام'), ctx())))).toContain('پاسخ نمایشی');
  });

  it('calls a tool with arguments from the schema, then answers with text', async () => {
    const called = await collectChat(adapter.chat(request('Tehran', { tools: [weather] }), ctx()));
    expect(called.finishReason).toBe('tool_calls');
    expect(called.toolCalls).toHaveLength(1);
    expect(called.toolCalls[0]?.name).toBe('get_weather');
    expect(JSON.parse(called.toolCalls[0]?.arguments ?? '')).toEqual({
      query: 'Tehran',
      days: 2,
      unit: 'c',
    });

    const answered = await collectChat(
      adapter.chat(
        request('', {
          tools: [weather],
          messages: [
            { role: 'user', content: 'Tehran' },
            {
              role: 'assistant',
              content: [{ type: 'tool_call', id: 'c', name: 'get_weather', arguments: '{}' }],
            },
            { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c', content: '21C' }] },
          ],
        }),
        ctx(),
      ),
    );
    expect(answered.finishReason).toBe('stop');
    expect(answered.text).toContain('21C');
  });

  it('honours tool choice none and named', async () => {
    const other = { name: 'other', parameters: {} };
    const none = await collectChat(
      adapter.chat(request('x', { tools: [weather], toolChoice: 'none' }), ctx()),
    );
    expect(none.toolCalls).toEqual([]);
    const named = await collectChat(
      adapter.chat(request('x', { tools: [weather, other], toolChoice: { name: 'other' } }), ctx()),
    );
    expect(named.toolCalls[0]?.name).toBe('other');
  });

  it('produces JSON that follows the requested schema', async () => {
    const schema = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        tags: { type: 'array', items: { $ref: '#/$defs/tag' } },
      },
      $defs: { tag: { type: 'string', maxLength: 4 } },
    };
    const out = await collectChat(
      adapter.chat(request('x', { responseFormat: { type: 'json_schema', schema } }), ctx()),
    );
    expect(JSON.parse(out.text)).toEqual({ title: 'demo response', tags: ['demo'] });
    const plain = await collectChat(
      adapter.chat(request('x', { responseFormat: { type: 'json_object' } }), ctx()),
    );
    expect(JSON.parse(plain.text)).toMatchObject({ demo: true });
  });

  it('survives a recursive branching schema', async () => {
    const node: Record<string, unknown> = { type: 'object', properties: {} };
    node.properties = Object.fromEntries('abcdefghij'.split('').map((k) => [k, { $ref: '#' }]));
    const out = await collectChat(
      adapter.chat(request('x', { responseFormat: { type: 'json_schema', schema: node } }), ctx()),
    );
    expect(() => JSON.parse(out.text) as unknown).not.toThrow();
  });

  it('counts images, names type and size, and does not pretend to see them', async () => {
    const png = { type: 'image', base64: 'AAAAAAA=', mediaType: 'image/png' } as const;
    const ask = (text: string, images: object[]) =>
      collectChat(
        adapter.chat(
          request('', {
            messages: [{ role: 'user', content: [{ type: 'text', text }, ...images] as never }],
          }),
          ctx(),
        ),
      );
    const none = await ask('Look', []);
    const two = await ask('Look', [png, { type: 'image', url: 'https://e.test/secret.png' }]);
    expect(two.text).toContain('This is a demo response');
    expect(two.text).toContain(
      'Images in this request: 2 (image/png, 5 bytes; by URL, not downloaded). The demo provider does not look at them.',
    );
    expect(two.text).not.toContain('secret');
    expect(none.text).not.toContain('Images');
    expect(two.usage!.inputTokens - none.usage!.inputTokens).toBe(2 * IMAGE_TOKENS_APPROXIMATE);
    const persian = await ask('ببین', [png, { type: 'image', url: 'https://e.test/a.png' }]);
    expect(persian.text).toContain('پاسخ نمایشی');
    // The Latin type and the number are isolated, so they keep their place in right-to-left text.
    expect(persian.text).toContain(
      'تعداد تصویرهای این درخواست: 2 (نوع \u2066image/png\u2069، حجم \u20665\u2069 بایت؛ با نشانی، دریافت نشد). ارائه‌دهندهٔ نمایشی به محتوای تصویرها نگاه نمی‌کند.',
    );
  });

  it('respects the output limit and stop sequences', async () => {
    const limited = await collectChat(adapter.chat(request('x', { maxOutputTokens: 5 }), ctx()));
    expect(limited).toMatchObject({ finishReason: 'length', usage: { outputTokens: 5 } });
    const stopped = await collectChat(adapter.chat(request('x', { stop: ['demo'] }), ctx()));
    expect(stopped.text).toBe('This is a ');
  });

  it('pads to a requested size and reports cached tokens as a separate category', async () => {
    const out = await collectChat(
      adapter.chat(request('[[demo:tokens=300]] [[demo:cached=5]]'), ctx()),
    );
    expect(out.usage?.outputTokens).toBe(300);
    expect(out.usage?.cachedInputTokens).toBe(5);
    expect(out.text).not.toContain('[[demo');
  });

  it('scripts failures through directives and lets route options win', async () => {
    const last = async (text: string, options = {}) =>
      (await drain(adapter.chat(request(text), ctx({ options, timeoutMs: 50 })))).at(-1);
    expect(await last('[[demo:error]]')).toMatchObject({
      error: { code: 'upstream_error', reachedProvider: true },
    });
    expect(await last('[[demo:connection_error]]')).toMatchObject({
      error: { reachedProvider: false },
    });
    expect(await last('[[demo:rate_limit]]')).toMatchObject({
      error: { attemptResult: 'rate_limited' },
    });
    expect(await last('[[demo:timeout]]')).toMatchObject({
      error: { code: 'upstream_timeout', attemptResult: 'timeout' },
    });
    expect(await last('hi', { behavior: 'error' })).toMatchObject({ type: 'error' });
    expect(await last('[[demo:error]]', { behavior: 'normal' })).toMatchObject({ type: 'usage' });

    const partial = await drain(adapter.chat(request('[[demo:partial_error]]'), ctx()));
    expect(partial.map((e) => e.type)).toEqual(['text_delta', 'text_delta', 'text_delta', 'error']);
    const silent = await drain(adapter.chat(request('[[demo:no_usage]]'), ctx()));
    expect(silent.at(-1)?.type).toBe('finish');
  });

  it('ships prices that keep a 40 % margin over the landed cost in every dimension', () => {
    for (const model of DEMO_MODELS) {
      const p = model.suggestedPrices;
      const cap = (v: bigint) => (v * 6_000n) / 10_000n;
      const max = {
        input: cap(p.input),
        cachedInput: cap(p.cachedInput),
        cacheWrite: cap(p.cacheWrite),
        output: cap(p.output),
        ...(p.perImage === undefined ? {} : { perImage: cap(p.perImage) }),
        ...(p.perAudioSecond === undefined ? {} : { perAudioSecond: cap(p.perAudioSecond) }),
        ...(p.perVideoSecond === undefined ? {} : { perVideoSecond: cap(p.perVideoSecond) }),
      };
      expect(withinMarginGuard(model.landedUnitCosts, max), model.id).toBe(true);
    }
  });
});
