import { NotFoundException } from '@nestjs/common';
import { inspect } from 'node:util';
import type { FastifyReply } from 'fastify';
import { BillingError, GATEWAY_CLIENT } from '@muxai/contracts';
import type { CanonicalStreamEvent, GatewayClient } from '@muxai/contracts';
import { DEMO_MODELS, type AdapterRegistry } from '@muxai/gateway';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMockUpstream } from '../../../../packages/gateway/test/mock-upstream.ts';
import { ADAPTERS } from '../../src/domains/gateway/adapters.provider.ts';
import { RequestLogService } from '../../src/domains/gateway/request-log.service.ts';
import { sendOpenAiError } from '../../src/domains/gateway/dialect-errors.ts';
import {
  API_KEY,
  keyPrincipal,
  sessionPrincipal,
  sseFrames,
  startHarness,
  waitFor,
  type Harness,
} from './harness.ts';

const PORT = 4111;
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
  await h.app.listen({ port: PORT, host: '127.0.0.1' });
});
afterAll(() => h.app.close());
beforeEach(() => {
  h.billing.reset();
  h.access.allowedModels = null;
  h.pricing.unpriced.clear();
});

const say = (content: string) => ({ messages: [{ role: 'user', content }] });
const onlyRequest = async (reservationId: string | undefined) =>
  h.prisma.gatewayRequest.findFirstOrThrow({
    where: { reservationId: reservationId ?? 'missing' },
    include: { attempts: { orderBy: { sequence: 'asc' } } },
  });

describe('POST /v1/chat/completions', () => {
  it('answers a non-streaming request and settles once with the reported usage', async () => {
    const res = await h.chat({ seed: 1, max_tokens: 100 });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-muxai-ignored-parameters']).toBe('seed');
    const body = res.json<{
      usage: Record<string, number>;
      choices: { message: { content: string } }[];
    }>();
    expect(body).toMatchObject({
      object: 'chat.completion',
      model: 'muxai-demo-large',
      choices: [{ index: 0, message: { role: 'assistant' }, finish_reason: 'stop' }],
    });
    expect(body.choices[0]?.message.content).toContain('demo response');

    expect(h.billing.authorized).toHaveLength(1);
    expect(h.billing.authorized[0]).toMatchObject({
      principal: keyPrincipal,
      funding: 'wallet',
      surface: 'api',
      modelId: 'muxai-demo-large',
      requestId: res.headers['x-request-id'],
      estimate: { maxOutputTokens: 100 },
    });
    expect(h.billing.settled).toHaveLength(1);
    expect(h.billing.released).toHaveLength(0);
    const settled = h.billing.settled[0];
    expect(settled).toMatchObject({
      outcome: 'completed',
      usage: {
        source: 'provider',
        outputTokens: body.usage.completion_tokens,
        inputTokens: body.usage.prompt_tokens,
      },
      attempts: [
        {
          routeId: 'route_demo_large',
          result: 'success',
          costVersionId: 'cost_demo_large_v1',
          landedUnitCosts: DEMO_MODELS[0]?.landedUnitCosts,
        },
      ],
    });
    // The reservation must have been large enough for what was used.
    expect(h.billing.authorized[0]?.estimate.inputTokens).toBeGreaterThanOrEqual(
      body.usage.prompt_tokens ?? Infinity,
    );

    const record = await onlyRequest(settled?.reservationId);
    expect(record).toMatchObject({
      workspaceId: 'ws_1',
      apiKeyId: 'key_1',
      status: 'COMPLETED',
      settlement: 'SETTLED',
      outputTokens: body.usage.completion_tokens,
      attempts: [{ sequence: 0, result: 'success' }],
    });
    expect(record.dispatchedAt).not.toBeNull();
    expect(inspect(record, { depth: null })).not.toContain('Hello');
  });

  it('streams chunks, ends with usage and [DONE], and has settled by then', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muxai-demo-small',
        ...say('Hi [[demo:chunk_delay=15]]'),
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    let text = '';
    let reads = 0;
    let settledAtDone = -1;
    const decoder = new TextDecoder();
    for await (const part of res.body ?? []) {
      reads += 1;
      text += decoder.decode(part, { stream: true });
      if (settledAtDone < 0 && text.includes('[DONE]')) settledAtDone = h.billing.settled.length;
    }
    expect(reads).toBeGreaterThan(3); // not buffered into one piece
    expect(settledAtDone).toBe(1);
    const frames = sseFrames(text);
    expect(frames.at(-1)).toBe('[DONE]');
    const usage = JSON.parse(frames.at(-2) ?? '') as {
      choices: unknown[];
      usage: { completion_tokens: number };
    };
    expect(usage.choices).toEqual([]);
    expect(h.billing.settled).toHaveLength(1);
    expect(h.billing.settled[0]).toMatchObject({
      outcome: 'completed',
      usage: { outputTokens: usage.usage.completion_tokens, source: 'provider' },
    });
  });

  it('returns tool calls and structured output', async () => {
    const tools = [
      {
        type: 'function',
        function: {
          name: 'lookup',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      },
    ];
    const called = (await h.chat({ ...say('Tehran'), tools })).json<{
      choices: {
        finish_reason: string;
        message: { content: null; tool_calls: { function: { arguments: string } }[] };
      }[];
    }>();
    expect(called.choices[0]).toMatchObject({
      finish_reason: 'tool_calls',
      message: { content: null },
    });
    expect(JSON.parse(called.choices[0]?.message.tool_calls[0]?.function.arguments ?? '')).toEqual({
      query: 'Tehran',
    });

    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const json = (
      await h.chat({ response_format: { type: 'json_schema', json_schema: { name: 'o', schema } } })
    ).json<{ choices: { message: { content: string } }[] }>();
    expect(JSON.parse(json.choices[0]?.message.content ?? '')).toEqual({ ok: true });
  });

  it('estimates and flags usage the provider never reported', async () => {
    const body = (await h.chat(say('Hi [[demo:no_usage]]'))).json<{
      usage: { completion_tokens: number };
    }>();
    expect(body.usage.completion_tokens).toBeGreaterThan(0);
    expect(h.billing.settled).toMatchObject([
      {
        outcome: 'completed',
        usage: { source: 'estimated', outputTokens: body.usage.completion_tokens },
        attempts: [{ usage: null }],
      },
    ]);
  });
});

describe('failures', () => {
  it('rejects a missing or wrong key in the OpenAI envelope', async () => {
    const res = await h.chat({}, { authorization: 'Bearer nope' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: {
        message: expect.any(String) as string,
        type: 'invalid_request_error',
        param: null,
        code: 'invalid_api_key',
      },
    });
    expect((await h.app.inject({ method: 'GET', url: '/v1/models' })).json()).toMatchObject({
      error: { code: 'invalid_api_key' },
    });
  });

  it.each([
    ['unknown model', { model: 'nope' }, 404, 'model_not_found'],
    ['embedding model', { model: 'muxai-demo-embed' }, 400, 'capability_unsupported'],
    [
      'image input to a model without vision',
      {
        model: 'muxai-demo-small',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'https://e.com/a.png' } }],
          },
        ],
      },
      400,
      'capability_unsupported',
    ],
    ['too many output tokens', { max_tokens: 1_000_000 }, 400, 'invalid_request'],
    ['invalid body', { messages: 'x' }, 400, 'invalid_request'],
  ])('refuses %s before any reservation', async (_name, body, status, code) => {
    const res = await h.chat(body);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ error: { type: 'invalid_request_error', code } });
    expect(h.billing.authorized).toHaveLength(0);
  });

  it('enforces model restrictions', async () => {
    h.access.allowedModels = ['muxai-demo-small'];
    expect((await h.chat({})).statusCode).toBe(403);
    expect((await h.chat({ model: 'muxai-demo-small' })).statusCode).toBe(200);
  });

  it('answers 402 on insufficient credit, also for streams, and calls no provider', async () => {
    for (const stream of [false, true]) {
      h.billing.refuseWith = new BillingError('INSUFFICIENT_CREDIT', 'x');
      const res = await h.chat({ stream });
      expect(res.statusCode).toBe(402);
      expect(res.json()).toMatchObject({
        error: { type: 'insufficient_quota', code: 'insufficient_credit' },
      });
      const record = await h.prisma.gatewayRequest.findUniqueOrThrow({
        where: { id: String(res.headers['x-request-id']) },
        include: { attempts: true },
      });
      expect(record).toMatchObject({
        status: 'REJECTED',
        dispatchedAt: null,
        attempts: [],
        settlement: 'NONE',
      });
    }
    expect(h.billing.settled).toHaveLength(0);
    expect(h.billing.released).toHaveLength(0);
  });

  it('answers 429 with Retry-After when a budget is reached', async () => {
    h.billing.refuseWith = new BillingError('BUDGET_EXCEEDED', 'x', {
      resetAt: new Date(Date.now() + 90_000).toISOString(),
    });
    const res = await h.chat({});
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(80);
  });

  it('releases when no provider was reached', async () => {
    const res = await h.chat({ ...say('[[demo:connection_error]]'), stream: true });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'upstream_error' } });
    expect(h.billing.released).toHaveLength(1);
    expect(h.billing.settled).toHaveLength(0);
    expect(await onlyRequest(h.billing.released[0]?.reservationId)).toMatchObject({
      status: 'FAILED',
      settlement: 'RELEASED',
      // One retry on the same route: nothing was sent, so nothing can be duplicated.
      attempts: [
        { reachedProvider: false, errorCode: 'upstream_error', supplierCost: 0n },
        { reachedProvider: false },
      ],
    });
  });

  it.each([
    ['its first attempt', 0, 'FAILED'],
    ['its retry', 1, 'INTERRUPTED'],
  ])('sends nothing more when it was given up before %s', async (_name, attempts, givenUp) => {
    const log = h.app.get(RequestLogService);
    const real = log.dispatching.bind(log);
    const states: string[] = [];
    const spy = vi.spyOn(log, 'dispatching').mockImplementation(async (id, reservationId) => {
      // As long suspended as it takes for the request to be closed.
      if (spy.mock.calls.length === attempts + 1) {
        const closed = await log.closeInterrupted(new Date(Date.now() + 60_000));
        states.push(...closed.filter((request) => request.id === id).map(({ status }) => status));
      }
      return real(id, reservationId);
    });
    const demo = h.app.get<AdapterRegistry>(ADAPTERS).get('demo')!;
    const calls = vi.spyOn(demo, 'chat');
    const res = await h.chat(say('[[demo:connection_error]]'));
    expect(res.statusCode).toBe(500);
    expect(states).toEqual([givenUp]);
    expect(calls).toHaveBeenCalledTimes(attempts);
    expect(h.billing.released).toHaveLength(1);
    expect(h.billing.settled).toHaveLength(0);
    spy.mockRestore();
    calls.mockRestore();
  });

  it('releases when the margin guard leaves no route', async () => {
    h.billing.maxLandedUnitCosts = { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n };
    const res = await h.chat({});
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(JSON.stringify(res.json())).not.toMatch(/margin|route_demo/);
    expect(h.billing.released).toHaveLength(1);
    expect(await onlyRequest(h.billing.released[0]?.reservationId)).toMatchObject({
      dispatchedAt: null,
      settlement: 'RELEASED',
    });
  });

  it('settles as failed, without usage, when the provider was reached but produced nothing', async () => {
    expect((await h.chat(say('[[demo:error]]'))).statusCode).toBe(502);
    expect(h.billing.settled).toMatchObject([
      {
        outcome: 'failed',
        usage: { inputTokens: 0, outputTokens: 0, source: 'unknown' },
        attempts: [
          { result: 'error', reachedProvider: true },
          { result: 'error', reachedProvider: true },
        ],
      },
    ]);
    expect(h.billing.released).toHaveLength(0);
  });

  it('ends a broken stream with an error frame and settles the delivered part', async () => {
    const res = await h.chat({ ...say('[[demo:partial_error]]'), stream: true });
    expect(res.statusCode).toBe(200);
    const frames = sseFrames(res.payload);
    expect(res.payload).not.toContain('[DONE]');
    expect(JSON.parse(frames.at(-1) ?? '')).toMatchObject({ error: { code: 'upstream_error' } });
    expect(h.billing.settled).toHaveLength(1);
    expect(h.billing.settled[0]).toMatchObject({
      outcome: 'partial',
      usage: { source: 'estimated' },
    });
    expect(h.billing.settled[0]?.usage.outputTokens).toBeGreaterThan(0);
  });

  it('charges nothing for a non-streaming answer that broke half-way', async () => {
    const res = await h.chat(say('[[demo:partial_error]]'));
    expect(res.statusCode).toBe(502);
    expect(h.billing.settled).toMatchObject([{ outcome: 'failed', usage: { outputTokens: 0 } }]);
  });

  it('repeats an unconfirmed settlement and keeps the hold visible if it never succeeds', async () => {
    h.billing.settleFailures = 1;
    expect((await h.chat({})).statusCode).toBe(200);
    expect(h.billing.settled).toHaveLength(1);

    h.billing.reset();
    h.billing.settleFailures = 99;
    const res = await h.chat({});
    expect(res.statusCode).toBe(200);
    const record = await h.prisma.gatewayRequest.findUniqueOrThrow({
      where: { id: String(res.headers['x-request-id']) },
    });
    expect(record).toMatchObject({
      status: 'COMPLETED',
      settlement: 'HELD',
      usageSource: 'provider',
    });
    expect(record.reservationId).not.toBeNull();
    expect(record.outputTokens).toBeGreaterThan(0);
  });
});

describe('sendOpenAiError', () => {
  // The global filter must delegate `/v1` errors here; see the integration requirements.
  it('keeps the status of framework errors and hides unexpected ones', () => {
    const render = (exception: unknown): [number, unknown] => {
      let status = 0;
      let body: unknown;
      const reply = {
        sent: false,
        raw: { headersSent: false, destroyed: false },
        status: (value: number) => ((status = value), reply),
        headers: () => reply,
        send: (value: unknown) => ((body = value), reply),
      };
      sendOpenAiError(reply as unknown as FastifyReply, exception);
      return [status, body];
    };
    expect(render(new NotFoundException('Cannot GET /v1/x'))).toMatchObject([
      404,
      { error: { type: 'invalid_request_error' } },
    ]);
    expect(
      render(
        Object.assign(new Error('too large'), {
          code: 'FST_ERR_CTP_BODY_TOO_LARGE',
          statusCode: 413,
        }),
      )[0],
    ).toBe(413);
    const [status, body] = render(new Error('password=hunter2'));
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });
});

describe('client disconnect', () => {
  async function abortAfter(
    prompt: string,
    stream: boolean,
    when: (text: string) => boolean,
  ): Promise<void> {
    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'muxai-demo-large', ...say(prompt), stream }),
    });
    if (!stream) {
      setTimeout(() => controller.abort(), 150);
      await expect(pending).rejects.toThrow();
      return;
    }
    const res = await pending;
    let text = '';
    await expect(
      (async () => {
        for await (const part of res.body ?? []) {
          text += new TextDecoder().decode(part);
          if (when(text)) controller.abort();
        }
      })(),
    ).rejects.toThrow();
  }

  it('settles the delivered part exactly once as partial', async () => {
    await abortAfter(
      '[[demo:tokens=2000]] [[demo:chunk_delay=20]]',
      true,
      (text) => text.split('data:').length > 4,
    );
    await waitFor(() => h.billing.settled.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.billing.settled).toHaveLength(1);
    expect(h.billing.released).toHaveLength(0);
    const settled = h.billing.settled[0];
    expect(settled).toMatchObject({
      outcome: 'partial',
      usage: { source: 'estimated' },
      attempts: [{ result: 'aborted' }],
    });
    expect(settled?.usage.inputTokens).toBeGreaterThan(0);
    expect(settled?.usage.outputTokens).toBeGreaterThan(0);
    expect(settled?.usage.outputTokens).toBeLessThan(500);
    await waitFor(async () => (await onlyRequest(settled?.reservationId)).settlement === 'SETTLED');
    expect(await onlyRequest(settled?.reservationId)).toMatchObject({
      status: 'PARTIAL',
      errorCode: 'client_closed_request',
    });
  });

  it('settles a non-streaming request the client abandoned', async () => {
    await abortAfter('[[demo:tokens=2000]] [[demo:chunk_delay=20]]', false, () => false);
    await waitFor(() => h.billing.settled.length > 0);
    expect(h.billing.settled).toMatchObject([
      { outcome: 'partial', attempts: [{ result: 'aborted' }] },
    ]);
  });
});

describe('routing with stored routes', () => {
  it('fails over from a failing HTTP supplier to the next route and charges once', async () => {
    const upstream = await startMockUpstream(4112);
    await h.prisma.gatewayProvider.create({
      data: {
        id: 'p_http',
        kind: 'openai_compatible',
        name: 'mock',
        baseUrl: upstream.baseUrl,
        enabled: true,
        options: { requiresApiKey: false },
      },
    });
    await h.prisma.providerRoute.create({
      data: {
        id: 'r_http',
        modelId: 'muxai-demo-large',
        providerId: 'p_http',
        upstreamModel: 'mock-1',
        priority: 1,
      },
    });
    try {
      upstream.enqueue({ status: 503, json: {} });
      const res = await h.chat({ seed: 5, reasoning_effort: 'low' });
      expect(res.statusCode).toBe(200);
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]?.body).toMatchObject({
        model: 'mock-1',
        max_tokens: 8192,
        seed: 5,
        reasoning_effort: 'low',
      });
      expect(h.billing.settled).toHaveLength(1);
      expect(h.billing.settled[0]?.attempts).toMatchObject([
        {
          routeId: 'r_http',
          result: 'error',
          reachedProvider: true,
          landedUnitCosts: null,
          costVersionId: null,
        },
        { routeId: 'route_demo_large', result: 'success' },
      ]);
    } finally {
      await h.prisma.providerRoute.delete({ where: { id: 'r_http' } });
      await h.prisma.gatewayProvider.delete({ where: { id: 'p_http' } });
      await upstream.close();
    }
  });

  it('keeps cost versions immutable and uses the latest effective one', async () => {
    const update = h.prisma.routeCostVersion.update({
      where: { id: 'cost_demo_small_v1' },
      data: { input: 1n },
    });
    await expect(update).rejects.toThrow(/immutable/);
    const base = {
      routeId: 'route_demo_small',
      input: 5n,
      cachedInput: 5n,
      cacheWrite: 5n,
      output: 5n,
    };
    await h.prisma.routeCostVersion.createMany({
      data: [
        { ...base, id: 'cost_now', effectiveFrom: new Date(Date.now() - 1_000) },
        { ...base, id: 'cost_future', effectiveFrom: new Date(Date.now() + 3_600_000) },
      ],
    });
    await h.chat({ model: 'muxai-demo-small' });
    expect(h.billing.settled[0]?.attempts[0]).toMatchObject({
      costVersionId: 'cost_now',
      landedUnitCosts: { input: 5n },
    });
  });
});

describe('model listings', () => {
  it('lists priced models in the OpenAI shape', async () => {
    h.pricing.unpriced.add('muxai-demo-small');
    const res = await h.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(res.json()).toEqual({
      object: 'list',
      data: ['muxai-demo-embed', 'muxai-demo-large'].map((id) => ({
        id,
        object: 'model',
        created: expect.any(Number) as number,
        owned_by: 'muxai',
        muxai: expect.any(Object) as object,
      })),
    });
  });

  it('serves the workspace list with prices and nothing about suppliers', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/api/models' })).statusCode).toBe(401);
    h.pricing.unpriced.add('muxai-demo-embed');
    h.access.allowedModels = ['muxai-demo-large', 'muxai-demo-embed'];
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/models',
      headers: { cookie: 'session=ok' },
    });
    const { data } = res.json<{ data: Record<string, unknown>[] }>();
    expect(data.map((m) => [m.id, m.prices === null])).toEqual([
      ['muxai-demo-embed', true],
      ['muxai-demo-large', false],
    ]);
    expect(data[1]).toMatchObject({
      demo: true,
      prices: { input: '2.000000000', output: '8.000000000' },
    });
    expect(Object.keys(data[1] ?? {}).sort()).toEqual([
      'capabilities',
      'contextWindow',
      'demo',
      'displayName',
      'id',
      'kind',
      'maxOutputTokens',
      'media',
      'prices',
    ]);
  });
});

describe('GatewayClient', () => {
  const request = (content: string) => ({
    model: 'muxai-demo-large',
    messages: [{ role: 'user' as const, content }],
    stream: true,
  });
  let client: GatewayClient;
  beforeAll(() => {
    client = h.app.get<GatewayClient>(GATEWAY_CLIENT);
  });

  it('runs the same sequence with subscription funding and refuses a reused request ID', async () => {
    const options = {
      funding: 'subscription' as const,
      requestId: `studio_${Date.now()}`,
      surface: 'studio_chat' as const,
    };
    const events: CanonicalStreamEvent[] = [];
    for await (const event of client.chat(request('hi'), sessionPrincipal, options))
      events.push(event);
    expect(events[0]?.type).toBe('start');
    expect(events.slice(-2).map((e) => e.type)).toEqual(['usage', 'finish']);
    expect(h.billing.authorized[0]).toMatchObject({
      funding: 'subscription',
      surface: 'studio_chat',
      principal: sessionPrincipal,
    });

    await expect(
      client.chat(request('hi'), sessionPrincipal, options)[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(h.billing.authorized).toHaveLength(1);
    expect(h.billing.settled).toHaveLength(1);
  });

  it('settles when the consumer leaves the loop', async () => {
    for await (const event of client.chat(request('hi'), sessionPrincipal, {
      funding: 'subscription',
      requestId: `leave_${Date.now()}`,
    })) {
      if (event.type === 'text_delta') break;
    }
    expect(h.billing.settled).toMatchObject([
      { outcome: 'partial', usage: { source: 'estimated' } },
    ]);
  });

  it('estimates without reserving', async () => {
    expect(await client.estimate(request('hi'), sessionPrincipal, 'subscription')).toBe(42n);
    expect(h.billing.authorized).toHaveLength(0);
  });
});
