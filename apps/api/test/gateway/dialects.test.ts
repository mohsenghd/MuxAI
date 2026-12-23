// Acceptance H over HTTP: embeddings, the Anthropic dialect, tools and structured output through a
// real (mock) supplier, breaker and capacity, and errors raised before a controller is chosen.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GATEWAY_CLIENT } from '@muxai/contracts';
import type { GatewayClient } from '@muxai/contracts';
import { IMAGE_TOKENS_APPROXIMATE } from '@muxai/gateway';
import {
  chunk,
  DONE,
  startMockUpstream,
  usageChunk,
} from '../../../../packages/gateway/test/mock-upstream.ts';
import type { MockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import { API_KEY, sessionPrincipal, sseFrames, startHarness, type Harness } from './harness.ts';

let h: Harness;
let upstream: MockUpstream;
const auth = { authorization: `Bearer ${API_KEY}` };

beforeAll(async () => {
  h = await startHarness();
  upstream = await startMockUpstream(4113);
  await h.prisma.gatewayProvider.create({
    data: {
      id: 'p_mock',
      kind: 'openai_compatible',
      name: 'mock',
      baseUrl: upstream.baseUrl,
      enabled: true,
      options: { requiresApiKey: false },
    },
  });
  await h.prisma.aiModel.create({
    data: {
      id: 'real',
      displayName: 'Real',
      capabilities: { streaming: true, tools: true, structuredOutput: true },
      contextWindow: 1_000,
      maxOutputTokens: 500,
      enabled: true,
    },
  });
  for (const id of ['r_1', 'r_2']) {
    await h.prisma.providerRoute.create({
      data: { id, modelId: 'real', providerId: 'p_mock', upstreamModel: id, enabled: id === 'r_1' },
    });
    await h.prisma.routeCostVersion.create({
      data: {
        id: `c_${id}`,
        routeId: id,
        input: 1_100_000n,
        cachedInput: 0n,
        cacheWrite: 0n,
        output: 2_200_000n,
        supplierPrices: { input: '1000000', cachedInput: '0', cacheWrite: '0', output: '2000000' },
        feeBps: 1_000,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      },
    });
  }
});
afterAll(async () => {
  await h.app.close();
  await upstream.close();
});
beforeEach(async () => {
  h.billing.reset();
  await h.resetRedis();
});

const post = (url: string, payload: object | string, headers: Record<string, string> = auth) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', ...headers },
    payload,
  });
const messages = (body: object, headers?: Record<string, string>) =>
  post(
    '/v1/messages',
    {
      model: 'muxai-demo-large',
      max_tokens: 200,
      messages: [{ role: 'user', content: 'Hi' }],
      ...body,
    },
    headers,
  );
const anthropicFrames = (payload: string) =>
  payload
    .trim()
    .split('\n\n')
    .map(
      (frame) =>
        JSON.parse(frame.split('\ndata: ')[1] ?? '{}') as Record<string, unknown> & {
          type: string;
        },
    );

describe('POST /v1/embeddings', () => {
  it('returns deterministic vectors, authorizes and settles once', async () => {
    const res = await post('/v1/embeddings', { model: 'muxai-demo-embed', input: ['a b', 'c'] });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      data: { index: number; embedding: number[] }[];
      usage: { prompt_tokens: number };
    }>();
    expect(body).toMatchObject({ object: 'list', model: 'muxai-demo-embed' });
    expect(body.data.map((d) => [d.index, d.embedding.length])).toEqual([
      [0, 256],
      [1, 256],
    ]);
    expect(h.billing.authorized[0]).toMatchObject({ estimate: { maxOutputTokens: 0 } });
    expect(h.billing.settled).toMatchObject([
      { outcome: 'completed', usage: { inputTokens: body.usage.prompt_tokens, outputTokens: 0 } },
    ]);
  });

  it('refuses a chat model, an embedding model for chat and an oversized input', async () => {
    expect(
      (await post('/v1/embeddings', { model: 'muxai-demo-large', input: 'x' })).json(),
    ).toMatchObject({
      error: { code: 'capability_unsupported' },
    });
    expect((await h.chat({ model: 'muxai-demo-embed' })).statusCode).toBe(400);
    const big = await post('/v1/embeddings', {
      model: 'muxai-demo-embed',
      input: 'word '.repeat(20_000),
    });
    expect(big.statusCode).toBe(400);
    expect(h.billing.authorized).toHaveLength(0);
  });

  it('serves AI Studio through GatewayClient.embed', async () => {
    const client = h.app.get<GatewayClient>(GATEWAY_CLIENT);
    const result = await client.embed(
      { model: 'muxai-demo-embed', input: ['x'] },
      sessionPrincipal,
      {
        funding: 'subscription',
        requestId: `embed_${Date.now()}`,
      },
    );
    expect(result.embeddings).toHaveLength(1);
    // What billing settled, for the cost of indexing a document.
    expect(result.charged).toBe(1n);
    expect(h.billing.authorized[0]).toMatchObject({ funding: 'subscription' });
  });
});

describe('POST /v1/messages', () => {
  it('answers in the Anthropic shape with x-api-key', async () => {
    const res = await messages(
      { top_k: 3 },
      { 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-muxai-ignored-parameters']).toBe('top_k');
    const body = res.json<{ usage: Record<string, number> }>();
    expect(body).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'muxai-demo-large',
      content: [{ type: 'text' }],
      stop_reason: 'end_turn',
    });
    expect(h.billing.settled[0]?.usage).toMatchObject({
      inputTokens: body.usage.input_tokens,
      outputTokens: body.usage.output_tokens,
    });
  });

  it('streams the documented sequence with a tool call and settles before the end', async () => {
    const res = await messages({
      stream: true,
      tools: [
        { name: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
      ],
      tool_choice: { type: 'any' },
    });
    expect(res.headers['content-type']).toContain('text/event-stream');
    const frames = anthropicFrames(res.payload);
    expect(frames[0]?.type).toBe('message_start');
    expect(frames.at(-1)?.type).toBe('message_stop');
    expect(frames.find((f) => f.type === 'content_block_start')).toMatchObject({
      content_block: { type: 'tool_use', name: 'lookup', input: {} },
    });
    expect(frames.at(-2)).toMatchObject({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
    });
    expect(h.billing.settled).toHaveLength(1);
  });

  it('uses its own error envelope before and during the stream', async () => {
    const denied = await messages({}, { 'x-api-key': 'wrong' });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
    const invalid = await messages({ max_tokens: undefined });
    expect(invalid.json()).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
      request_id: expect.stringMatching(/^req_/) as string,
    });
    const broken = await messages({
      stream: true,
      messages: [{ role: 'user', content: '[[demo:partial_error]]' }],
    });
    expect(broken.statusCode).toBe(200);
    expect(anthropicFrames(broken.payload).at(-1)).toMatchObject({
      type: 'error',
      error: { type: 'api_error' },
    });
    expect(broken.payload).not.toContain('message_stop');
  });
});

describe('image input', () => {
  // A real 1x1 picture, 67 bytes.
  const PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
  const url = `data:image/png;base64,${PNG}`;
  const model = 'muxai-demo-large';
  const text = 'What is this?';
  const requests = (image: boolean) =>
    [
      [
        '/v1/chat/completions',
        {
          model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text },
                ...(image ? [{ type: 'image_url', image_url: { url } }] : []),
              ],
            },
          ],
        },
      ],
      [
        '/v1/messages',
        {
          model,
          max_tokens: 500,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text },
                ...(image
                  ? [
                      {
                        type: 'image',
                        source: { type: 'base64', media_type: 'image/png', data: PNG },
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      ],
      [
        '/v1/responses',
        {
          model,
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text },
                ...(image ? [{ type: 'input_image', image_url: url }] : []),
              ],
            },
          ],
        },
      ],
      [
        `/v1beta/models/${model}:generateContent`,
        {
          contents: [
            {
              parts: [
                { text },
                ...(image ? [{ inlineData: { mimeType: 'image/png', data: PNG } }] : []),
              ],
            },
          ],
        },
      ],
    ] as const;

  it.each([0, 1, 2, 3])('is answered, counted and settled (shape %i)', async (i) => {
    const [path, body] = requests(true)[i]!;
    const res = await post(path, body);
    expect(res.statusCode, res.payload).toBe(200);
    expect(res.payload).toContain('demo response');
    expect(res.payload).toContain(
      `Images in this request: 1 (image/png, ${Buffer.from(PNG, 'base64').length} bytes). The demo provider does not look at them.`,
    );
    await post(path, requests(false)[i]![1]);
    const [withImage, without] = h.billing.settled.map(({ usage }) => usage.inputTokens);
    expect(withImage! - without!).toBe(IMAGE_TOKENS_APPROXIMATE);
    // The hold covers more than what is charged.
    expect(h.billing.authorized[0]!.estimate.inputTokens).toBeGreaterThan(withImage!);
  });

  it.each([0, 1, 2, 3])('is refused by a model without vision (shape %i)', async (i) => {
    const [path, body] = requests(true)[i]!;
    const small = 'muxai-demo-small';
    const res = await post(path.replace(model, small), { ...body, model: small });
    expect(res.statusCode).toBe(400);
    expect(res.payload).toContain('does not support: vision');
    expect(h.billing.authorized).toHaveLength(0);
  });
});

describe('errors before a controller is chosen', () => {
  it('answers in the dialect of the path and echoes nothing', async () => {
    const malformed = await post('/v1/chat/completions', '{"secret-value');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: { type: 'invalid_request_error' } });
    expect(malformed.payload).not.toContain('secret-value');
    const unknown = await h.app.inject({ method: 'GET', url: '/v1/nothing?key=mux_secret' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { type: 'invalid_request_error', param: null } });
    expect(unknown.payload).not.toMatch(/mux_secret|nothing/);
    const count = await post('/v1/messages/count_tokens', {});
    expect(count.statusCode).toBe(404);
    expect(count.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } });
    expect((await post('/v1/messages', '{')).json()).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
    });
    // Other surfaces keep the platform envelope.
    expect((await h.app.inject({ url: '/api/nothing' })).json()).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
  });
});

describe('through an HTTP supplier', () => {
  it('passes streamed tool-call deltas and json_schema through and meters the supplier cost', async () => {
    upstream.enqueue({
      steps: [
        chunk({
          tool_calls: [
            { index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '' } },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }),
        chunk({}, 'tool_calls'),
        usageChunk({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }),
        DONE,
      ],
    });
    const schema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
    const res = await h.chat({
      model: 'real',
      stream: true,
      parallel_tool_calls: false,
      tools: [{ type: 'function', function: { name: 'f', parameters: schema } }],
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema, strict: true } },
    });
    const deltas = sseFrames(res.payload)
      .filter((frame) => frame !== '[DONE]')
      .flatMap(
        (frame) =>
          (
            JSON.parse(frame) as {
              choices: { delta: { tool_calls?: { function: { arguments?: string } }[] } }[];
            }
          ).choices[0]?.delta.tool_calls ?? [],
      );
    expect(deltas.map((d) => d.function.arguments ?? '').join('')).toBe('{"q":"x"}');
    expect(upstream.requests.at(-1)?.body).toMatchObject({
      model: 'r_1',
      parallel_tool_calls: false,
      tools: [{ function: { name: 'f' } }],
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema, strict: true } },
    });

    // The usage record, the attempt and what billing received agree.
    const settled = h.billing.settled[0];
    const row = await h.prisma.gatewayRequest.findFirstOrThrow({
      where: { reservationId: settled?.reservationId ?? '' },
      include: { attempts: true },
    });
    expect(settled?.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      source: 'provider',
    });
    expect(row).toMatchObject({ inputTokens: 100, outputTokens: 50, usageSource: 'provider' });
    expect(row.attempts[0]?.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
    // 100 x 0.001 USD/1M + 50 x 0.002 USD/1M at supplier prices, without the procurement fee.
    expect(row.attempts[0]?.supplierCost).toBe(200n);
    expect(settled?.attempts[0]?.landedUnitCosts).toMatchObject({ input: 1_100_000n });
  });

  it.each([
    ['/v1/chat/completions', { messages: [{ role: 'user', content: 'Hi' }] }, 'model'],
    [
      '/v1/chat/completions',
      { messages: [{ role: 'user', content: 'Hi' }], stream: true },
      'model',
    ],
    ['/v1/messages', { messages: [{ role: 'user', content: 'Hi' }], max_tokens: 50 }, 'model'],
    ['/v1/responses', { input: 'Hi' }, 'model'],
    [
      '/v1beta/models/asked:generateContent',
      { contents: [{ parts: [{ text: 'Hi' }] }] },
      'modelVersion',
    ],
  ])(
    'never uses or reports another model, also after failover: %s %#',
    async (path, body, field) => {
      const { providerRoute, aiModel } = h.prisma;
      const route = (upstreamModel: string, priority: number) => ({
        providerId: 'p_mock',
        upstreamModel,
        priority,
      });
      const model = { capabilities: { streaming: true }, enabled: true };
      await aiModel.create({
        data: {
          ...model,
          id: 'asked',
          displayName: 'Asked',
          maxOutputTokens: 500,
          routes: { create: [route('map-1', 1), route('map-2', 2)] },
        },
      });
      // A tempting neighbour: another model at the same supplier, first in line.
      await aiModel.create({
        data: {
          ...model,
          id: 'other',
          displayName: 'Other',
          routes: { create: route('map-0', 0) },
        },
      });
      try {
        const before = upstream.requests.length;
        upstream.enqueue({ status: 503, json: {} });
        // The supplier calls itself 'mock' in every chunk; the customer must not see that.
        upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
        const res = await post(path, { ...body, ...(field === 'model' ? { model: 'asked' } : {}) });
        expect(res.statusCode, res.payload).toBe(200);
        expect(upstream.requests.slice(before).map((r) => r.body.model)).toEqual([
          'map-1',
          'map-2',
        ]);
        const reported = [...res.payload.matchAll(new RegExp(`"${field}":"([^"]*)"`, 'g'))];
        expect(new Set(reported.map((match) => match[1]))).toEqual(new Set(['asked']));
        expect(h.billing.authorized.map((a) => a.modelId)).toEqual(['asked']);

        // With every route of the model failing, the request fails instead of moving to the neighbour.
        const failing = upstream.requests.length;
        for (let i = 0; i < 4; i += 1) upstream.enqueue({ status: 503, json: {} });
        const failed = await post(path, {
          ...body,
          ...(field === 'model' ? { model: 'asked' } : {}),
        });
        expect(failed.statusCode).toBe(502);
        expect(new Set(upstream.requests.slice(failing).map((r) => r.body.model))).toEqual(
          new Set(['map-1', 'map-2']),
        );
      } finally {
        const modelId = { in: ['asked', 'other'] };
        await providerRoute.deleteMany({ where: { modelId } });
        await aiModel.deleteMany({ where: { id: modelId } });
      }
    },
  );

  it('checks the context window and caps the default output', async () => {
    const tooLong = await h.chat({
      model: 'real',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'a'.repeat(2_400) }],
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toMatchObject({
      error: { message: expect.stringContaining('context window') as string },
    });
    expect(h.billing.authorized).toHaveLength(0);
    upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
    await h.chat({ model: 'real', messages: [{ role: 'user', content: 'a'.repeat(2_400) }] });
    const sent = Number(upstream.requests.at(-1)?.body.max_tokens);
    expect(sent).toBeGreaterThan(300);
    expect(sent).toBeLessThan(500);
  });

  it('opens the breaker, routes around it and shows it to the operator', async () => {
    await h.prisma.providerRoute.update({ where: { id: 'r_1' }, data: { options: {} } });
    // Two attempts per request; the fifth failure in a row opens the breaker.
    for (let i = 0; i < 5; i += 1) upstream.enqueue({ status: 500, json: {} });
    for (let i = 0; i < 3; i += 1) {
      expect((await h.chat({ model: 'real' })).statusCode).toBe(502);
    }
    const before = upstream.requests.length;
    expect((await h.chat({ model: 'real' })).statusCode).toBe(503);
    expect(upstream.requests.length).toBe(before);

    await h.prisma.providerRoute.update({ where: { id: 'r_2' }, data: { enabled: true } });
    upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
    expect((await h.chat({ model: 'real' })).statusCode).toBe(200);
    expect(upstream.requests.at(-1)?.body.model).toBe('r_2');

    const health = await h.app.inject({
      url: '/api/admin/gateway/health',
      headers: { cookie: 'session=operator' },
    });
    expect(health.statusCode).toBe(200);
    const { data } = health.json<{
      data: {
        sharedState: string;
        providers: { id: string; routes: object[] }[];
        recentFailures: object[];
      };
    }>();
    expect(data.sharedState).toBe('redis');
    expect(data.providers.find((p) => p.id === 'p_mock')?.routes).toMatchObject([
      { routeId: 'r_1', breaker: 'open', failures: 5 },
      { routeId: 'r_2', breaker: 'closed', failures: 0 },
    ]);
    expect(data.recentFailures.length).toBeGreaterThan(0);
    expect(health.payload).not.toContain('Hello');
    expect(
      (
        await h.app.inject({
          url: '/api/admin/gateway/health',
          headers: { cookie: 'session=admin' },
        })
      ).statusCode,
    ).toBe(403);
    await h.prisma.providerRoute.update({ where: { id: 'r_2' }, data: { enabled: false } });
  });

  it('enforces maxConcurrency across parallel requests', async () => {
    await h.prisma.providerRoute.update({ where: { id: 'r_1' }, data: { maxConcurrency: 1 } });
    upstream.enqueue({
      steps: [{ waitMs: 300 }, chunk({ content: 'ok' }), chunk({}, 'stop'), DONE],
    });
    const slow = h.chat({ model: 'real' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await h.chat({ model: 'real' })).statusCode).toBe(503);
    expect((await slow).statusCode).toBe(200);
    upstream.enqueue({ steps: [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE] });
    expect((await h.chat({ model: 'real' })).statusCode).toBe(200);
    await h.prisma.providerRoute.update({ where: { id: 'r_1' }, data: { maxConcurrency: null } });
  });
});
