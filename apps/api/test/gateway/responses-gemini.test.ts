// /v1/responses, the Gemini dialect and single-model lookups over HTTP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { API_KEY, startHarness, type Harness } from './harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.app.close());
beforeEach(async () => {
  h.billing.reset();
  await h.resetRedis();
});

const MODEL = 'muxai-demo-large';
const bearer = { authorization: `Bearer ${API_KEY}` };
const google = { 'x-goog-api-key': API_KEY };
const post = (url: string, payload: object, headers: Record<string, string>) =>
  h.app.inject({ method: 'POST', url, headers, payload });
const get = (url: string, headers: Record<string, string>) =>
  h.app.inject({ method: 'GET', url, headers });
const lastRequest = () => h.prisma.gatewayRequest.findFirst({ orderBy: { createdAt: 'desc' } });
const jsonFrames = (payload: string) =>
  payload
    .trim()
    .split('\n\n')
    .map(
      (frame) =>
        JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Record<string, unknown> & {
          type?: string;
          error?: unknown;
        },
    );

describe('POST /v1/responses', () => {
  it('answers and settles once', async () => {
    const res = await post(
      '/v1/responses',
      { model: MODEL, input: 'Hello', max_output_tokens: 100, metadata: {} },
      bearer,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ object: 'response', status: 'completed', model: MODEL });
    expect(res.headers['x-muxai-ignored-parameters']).toBe('metadata');
    expect(h.billing.settled).toHaveLength(1);
    expect(h.billing.authorized[0]).toMatchObject({ estimate: { maxOutputTokens: 100 } });
    expect(await lastRequest()).toMatchObject({
      dialect: 'openai_responses',
      settlement: 'SETTLED',
    });
  });

  it('streams, and ends a failure after content with response.failed', async () => {
    const ok = await post('/v1/responses', { model: MODEL, input: 'Hello', stream: true }, bearer);
    expect(ok.headers['content-type']).toContain('text/event-stream');
    expect(jsonFrames(ok.payload).at(-1)?.type).toBe('response.completed');
    const broken = await post(
      '/v1/responses',
      { model: MODEL, input: '[[demo:partial_error]] Hello', stream: true },
      bearer,
    );
    expect(jsonFrames(broken.payload).at(-1)?.type).toBe('response.failed');
    expect(h.billing.settled.map(({ outcome }) => outcome)).toEqual(['completed', 'partial']);
  });

  it('names its own fields when the model limits are exceeded', async () => {
    const param = async (extra: object) =>
      (
        (await post('/v1/responses', { model: MODEL, input: 'x', ...extra }, bearer)).json() as {
          error: { param: string };
        }
      ).error.param;
    expect(await param({ max_output_tokens: 8_193 })).toBe('max_output_tokens');
    expect(await param({ input: 'word '.repeat(110_000) })).toBe('input');
  });

  it('uses the OpenAI error envelope', async () => {
    const res = await post(
      '/v1/responses',
      { model: MODEL, input: 'x', conversation: 'c' },
      bearer,
    );
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { param: 'conversation' } });
    expect((await post('/v1/responses', { model: MODEL, input: 'x' }, {})).statusCode).toBe(401);
    expect(h.billing.authorized).toHaveLength(0);
  });
});

describe('Gemini dialect', () => {
  const body = { contents: [{ parts: [{ text: 'Hello' }] }] };
  const url = (method: string) => `/v1beta/models/${MODEL}:${method}`;

  it('generates with x-goog-api-key and settles once', async () => {
    const res = await post(url('generateContent'), body, google);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      candidates: [{ content: { role: 'model' }, finishReason: 'STOP' }],
      modelVersion: MODEL,
    });
    expect(h.billing.settled).toHaveLength(1);
    expect(await lastRequest()).toMatchObject({ dialect: 'gemini', stream: false });
  });

  it('streams as SSE, or as an array without alt=sse', async () => {
    const sse = await post(`${url('streamGenerateContent')}?alt=sse`, body, google);
    const frames = jsonFrames(sse.payload);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.at(-1)).toMatchObject({ candidates: [{ finishReason: 'STOP' }] });
    const array = await post(url('streamGenerateContent'), body, google);
    expect(array.json()).toMatchObject([{ candidates: [{ finishReason: 'STOP' }] }]);
  });

  it('answers errors in the Google envelope, before and inside the controller', async () => {
    const anonymous = await post(url('generateContent'), body, {});
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ error: { code: 401, status: 'UNAUTHENTICATED' } });
    for (const path of [
      '/v1beta/nothing',
      url('countTokens'),
      '/v1beta/models/none:generateContent',
    ]) {
      const res = await post(path, body, google);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });
    }
    expect((await post(url('generateContent'), {}, google)).json()).toMatchObject({
      error: { code: 400, status: 'INVALID_ARGUMENT' },
    });
    expect(h.billing.authorized).toHaveLength(0);
  });
});

describe('models', () => {
  it('lists and finds single models in both dialects, usable ones only', async () => {
    const list = (await get('/v1/models', bearer)).json<{ data: { id: string }[] }>().data;
    expect(list.map(({ id }) => id)).toContain(MODEL);
    expect((await get(`/v1/models/${MODEL}`, bearer)).json()).toMatchObject({ id: MODEL });
    expect((await get('/v1/models/muxai-demo-image', bearer)).statusCode).toBe(404);
    const gemini = (await get('/v1beta/models', google)).json<{ models: { name: string }[] }>();
    expect(gemini.models.map(({ name }) => name)).toContain(`models/${MODEL}`);
    expect(gemini.models.map(({ name }) => name)).not.toContain('models/muxai-demo-embed');
    expect((await get(`/v1beta/models/${MODEL}`, google)).json()).toMatchObject({
      name: `models/${MODEL}`,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
    });
    expect((await get('/v1beta/models/none', google)).statusCode).toBe(404);
  });

  it('describes capabilities, limits and prices, and nothing about suppliers', async () => {
    const single = await get(`/v1/models/${MODEL}`, bearer);
    expect(single.json()).toMatchObject({
      object: 'model',
      muxai: {
        kind: 'chat',
        demo: true,
        capabilities: {
          streaming: true,
          tools: true,
          structured_output: true,
          vision: true,
          embeddings: false,
        },
        context_window: 128_000,
        max_output_tokens: 8_192,
        prices: {
          currency: 'USD',
          per_million_tokens: {
            input: '2.000000000',
            cached_input: '0.200000000',
            cache_write: '2.500000000',
            output: '8.000000000',
          },
        },
      },
    });
    const list = await get('/v1/models', bearer);
    expect(list.json<{ data: { id: string }[] }>().data).toContainEqual(single.json());
    const gemini = await get('/v1beta/models', google);
    expect(gemini.json()).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({
          name: `models/${MODEL}`,
          description: 'Supports: streaming, function calling, structured output, image input.',
          inputTokenLimit: 128_000,
          outputTokenLimit: 8_192,
        }),
      ]) as unknown,
    });
    for (const { payload } of [single, list, gemini]) {
      expect(payload).not.toMatch(
        /route|provider|supplier|cost|margin|upstream|demo:\/\/|baseUrl/i,
      );
      for (const route of await h.prisma.providerRoute.findMany()) {
        expect(payload).not.toContain(route.id);
        expect(payload).not.toContain(`"${route.upstreamModel}"`);
      }
    }
  });

  it('tells a restricted key nothing about other models', async () => {
    h.access.allowedModels = ['muxai-demo-small'];
    try {
      for (const res of [await get('/v1/models', bearer), await get('/v1beta/models', google)]) {
        expect(res.payload).toContain('muxai-demo-small');
        expect(res.payload).not.toContain(MODEL);
        expect(res.payload).not.toContain('muxai-demo-embed');
      }
      expect((await get(`/v1/models/${MODEL}`, bearer)).statusCode).toBe(404);
      expect((await get(`/v1beta/models/${MODEL}`, google)).statusCode).toBe(404);
    } finally {
      h.access.allowedModels = null;
    }
  });
});
