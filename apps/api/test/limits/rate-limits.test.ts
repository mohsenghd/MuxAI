// Acceptance I: request and token limits with a controlled clock, over HTTP and Redis.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AllowanceInfo, LimitStatusDto, RateLimitRuleDto } from '@muxai/contracts';
import { RateLimitService } from '../../src/domains/gateway/limits/rate-limit.service.ts';
import { GatewayRedis } from '../../src/domains/gateway/state/gateway-redis.ts';
import {
  API_KEY,
  keyPrincipal,
  sessionPrincipal,
  startHarness,
  type Harness,
} from '../gateway/harness.ts';

const START = Date.parse('2026-06-01T00:00:00.000Z');
const SECOND = 1_000;
const DAY = 86_400_000;
const MODEL = 'muxai-demo-large';
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.app.close());
beforeEach(async () => {
  await h.prisma.gatewayRateLimitRule.deleteMany();
  h.app.get(RateLimitService).invalidate();
  await h.resetRedis();
  h.billing.reset();
  h.fakes.allowance = null;
  h.fakes.allowanceError = null;
  h.fakes.now = new Date(START);
});

const advance = (ms: number) => {
  h.fakes.now = new Date((h.fakes.now?.getTime() ?? START) + ms);
};
const api = async <T = RateLimitRuleDto>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  cookie = 'session=admin',
) => {
  const res = await h.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
  const body = res.json<{ data: T; error?: { code: string } }>();
  return { status: res.statusCode, data: body.data, code: body.error?.code };
};
const RULES = '/api/workspaces/current/rate-limits';
const addRule = async (rule: object) => {
  const res = await api('POST', RULES, rule);
  expect(res.status).toBe(201);
  return res.data;
};
const chat = (key = '', body: object = {}) =>
  h.chat({ max_tokens: 10, ...body }, { authorization: `Bearer ${API_KEY}${key && `_${key}`}` });
const statuses = async (count: number, key = '') => {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push((await chat(key)).statusCode);
  return out;
};

describe('windows', () => {
  it.each([
    ['1m', 60 * SECOND, 5 * SECOND],
    ['5m', 300 * SECOND, 30 * SECOND],
    ['1h', DAY / 24, 300 * SECOND],
    ['1d', DAY, DAY / 24],
    ['7d', 7 * DAY, DAY / 4],
    ['30d', 30 * DAY, DAY],
  ])('limits requests per %s and frees them after the window', async (window, sizeMs, bucketMs) => {
    await addRule({ scope: 'workspace', window, maxRequests: 2 });
    expect(await statuses(2)).toEqual([200, 200]);
    const refused = await chat();
    expect(refused.statusCode).toBe(429);
    const waitSeconds = (sizeMs + bucketMs) / SECOND;
    expect(refused.headers['retry-after']).toBe(String(waitSeconds));
    expect(refused.json()).toMatchObject({
      error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' },
    });
    expect(refused.headers).toMatchObject({
      'x-ratelimit-limit-requests': '2',
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': `${waitSeconds}s`,
      'x-muxai-limit-used': '2',
      'x-muxai-limit-scope': 'workspace',
      'x-muxai-limit-window': window,
      'x-muxai-limit-reset-at': new Date(START + waitSeconds * SECOND).toISOString(),
    });
    expect(h.billing.authorized).toHaveLength(2); // a refusal costs and reserves nothing

    advance(sizeMs - 1);
    expect((await chat()).statusCode).toBe(429);
    advance(waitSeconds * SECOND - (sizeMs - 1));
    expect(await statuses(3)).toEqual([200, 200, 429]);
  });

  it('slides: usage leaves in the order it arrived', async () => {
    await addRule({ scope: 'workspace', window: '1m', maxRequests: 2 });
    await chat();
    advance(30 * SECOND);
    await chat();
    expect((await chat()).headers['retry-after']).toBe('35');
    advance(35 * SECOND);
    expect(await statuses(2)).toEqual([200, 429]);
  });
});

describe('scopes', () => {
  it('counts keys separately and the workspace together, also in parallel', async () => {
    await addRule({ scope: 'api_key', window: '1m', maxRequests: 3 });
    await addRule({ scope: 'workspace', window: '5m', maxRequests: 7 });
    const results = await Promise.all(
      ['a', 'b', 'c'].flatMap((key) =>
        Array.from({ length: 6 }, () => chat(key).then((r) => [key, r.statusCode] as const)),
      ),
    );
    const passed = results.filter(([, status]) => status === 200);
    expect(passed).toHaveLength(7);
    for (const key of ['a', 'b', 'c'])
      expect(passed.filter(([k]) => k === key).length).toBeLessThanOrEqual(3);
    expect(results.every(([, status]) => status === 200 || status === 429)).toBe(true);
    // No partial increments: refused requests are not counted anywhere.
    const limits = await h.app.get(RateLimitService).status(keyPrincipal, []);
    expect(limits.find((l) => l.scope === 'workspace')?.current).toBe(7);
  });

  it('applies member and model limits, and one key to its own target only', async () => {
    await addRule({ scope: 'model', targetId: 'muxai-demo-small', window: '1m', maxRequests: 1 });
    expect((await chat('', { model: 'muxai-demo-small' })).statusCode).toBe(200);
    expect((await chat('', { model: 'muxai-demo-small' })).statusCode).toBe(429);
    expect((await chat()).statusCode).toBe(200);
    await addRule({ scope: 'api_key', targetId: 'key_a', window: '1m', maxRequests: 1 });
    expect(await statuses(2, 'a')).toEqual([200, 429]);
    expect(await statuses(2, 'b')).toEqual([200, 200]);
    // Both keys belong to user_1, who also counts in Studio.
    await addRule({ scope: 'member', window: '1h', maxRequests: 1 });
    expect((await chat('b')).statusCode).toBe(200);
    const inStudio = await h.app
      .get(RateLimitService)
      .check(sessionPrincipal, 'muxai-demo-large', { requests: 1, tokens: 1 });
    expect(inStudio).toMatchObject({
      allowed: false,
      scope: 'member',
      window: '1h',
      metric: 'requests',
      current: 1,
      limit: 1,
    });
  });

  it('enforces plan limits for the subscription, tolerates only the placeholder port', async () => {
    const limits = h.app.get(RateLimitService);
    const cost = { requests: 1, tokens: 1 };
    h.fakes.allowance = {
      seatId: 'seat_1',
      rateLimits: [{ window: '1m', maxRequests: 1, maxTokens: null }],
    } as unknown as AllowanceInfo;
    expect(await limits.check(sessionPrincipal, 'm', cost)).toEqual({ allowed: true });
    expect(await limits.check(sessionPrincipal, 'm', cost)).toMatchObject({
      allowed: false,
      scope: 'plan',
    });
    expect(await limits.check(keyPrincipal, 'm', cost)).toEqual({ allowed: true });
    h.fakes.allowanceError = new Error('EntitlementPort.getAllowance is not implemented yet');
    expect(await limits.check(sessionPrincipal, 'm', cost)).toEqual({ allowed: true });
    h.fakes.allowanceError = new Error('connection lost');
    await expect(limits.check(sessionPrincipal, 'm', cost)).rejects.toThrow('connection lost');
  });
});

describe('tokens', () => {
  it('reserves the estimate, then counts what was really used', async () => {
    await addRule({ scope: 'workspace', window: '1h', maxTokens: 5_000 });
    const res = await chat('', { max_tokens: 4_000 });
    expect(res.statusCode).toBe(200);
    const { usage } = res.json<{ usage: { total_tokens: number } }>();
    const [status] = await h.app.get(RateLimitService).status(keyPrincipal, []);
    expect(status).toMatchObject({ metric: 'tokens', current: usage.total_tokens, limit: 5_000 });

    // A failed request gives its tokens back but stays counted as a request.
    await addRule({ scope: 'workspace', window: '1d', maxRequests: 100 });
    await chat('', { max_tokens: 4_000, messages: [{ role: 'user', content: '[[demo:error]]' }] });
    const after = await h.app.get(RateLimitService).status(keyPrincipal, []);
    expect(after.find((l) => l.window === '1h')?.current).toBe(usage.total_tokens);
    expect(after.find((l) => l.window === '1d')?.current).toBe(1);

    const tooLarge = await chat('', { max_tokens: 6_000 });
    expect(tooLarge.statusCode).toBe(429);
    expect(tooLarge.json<{ error: { message: string } }>().error.message).toContain(
      'lower the maximum output',
    );
  });

  describe('a request larger than the whole limit', () => {
    const post = (url: string, payload: object) =>
      h.app.inject({ method: 'POST', url, headers: { 'x-api-key': API_KEY }, payload });
    const user = [{ role: 'user', content: 'Hi' }];
    const send = {
      chat: (max: number) => chat('', { max_tokens: max }),
      responses: (max: number) =>
        post('/v1/responses', { model: MODEL, input: 'Hi', max_output_tokens: max }),
      messages: (max: number) =>
        post('/v1/messages', { model: MODEL, messages: user, max_tokens: max }),
      gemini: (max: number) =>
        post(`/v1beta/models/${MODEL}:generateContent`, {
          contents: [{ parts: [{ text: 'Hi' }] }],
          generationConfig: { maxOutputTokens: max },
        }),
    };

    it.each([
      ['chat', { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' } }],
      ['responses', { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' } }],
      ['messages', { type: 'error', error: { type: 'rate_limit_error' } }],
      ['gemini', { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }],
    ] as const)('is refused for good, one that fits later is not: %s', async (dialect, shape) => {
      await addRule({ scope: 'workspace', window: '1m', maxTokens: 1_000 });
      const never = await send[dialect](2_000);
      expect(never.statusCode).toBe(429);
      expect(never.headers['x-should-retry']).toBe('false');
      expect(never.headers).not.toHaveProperty('retry-after');
      expect(never.headers).not.toHaveProperty('x-ratelimit-reset-tokens');
      expect(never.headers).toMatchObject({
        'x-ratelimit-limit-tokens': '1000',
        'x-ratelimit-remaining-tokens': '1000',
      });
      expect(never.json()).toMatchObject(shape);
      const { message } = never.json<{ error: { message: string } }>().error;
      expect(message).toMatch(/single request counts as up to 2\d{3} tokens.* 1000 tokens per 1m/);

      await h.app.get(RateLimitService).check(keyPrincipal, MODEL, { requests: 1, tokens: 900 });
      const later = await send[dialect](500);
      expect(later.statusCode).toBe(429);
      expect(later.headers['retry-after']).toBe('65');
      expect(later.headers).toMatchObject({
        'x-ratelimit-limit-tokens': '1000',
        'x-ratelimit-remaining-tokens': '100',
        'x-ratelimit-reset-tokens': '65s',
        'x-muxai-limit-used': '900',
      });
      expect(later.headers).not.toHaveProperty('x-should-retry');
      expect(later.json()).toMatchObject(shape);
      advance(65 * SECOND);
      expect((await send[dialect](500)).statusCode).toBe(200);
    });

    it('is recognised when another limit is full for longer', async () => {
      await addRule({ scope: 'workspace', window: '1m', maxTokens: 1_000 });
      await addRule({ scope: 'workspace', window: '7d', maxRequests: 1 });
      expect((await send.chat(500)).statusCode).toBe(200);
      const res = await send.chat(2_000);
      expect(res.headers['x-should-retry']).toBe('false');
      expect(res.headers).not.toHaveProperty('retry-after');
    });

    it('covers embeddings', async () => {
      await addRule({ scope: 'workspace', window: '1m', maxTokens: 10 });
      const res = await post('/v1/embeddings', {
        model: 'muxai-demo-embed',
        input: 'word '.repeat(100),
      });
      expect(res.statusCode).toBe(429);
      expect(res.headers['x-should-retry']).toBe('false');
      expect(res.headers).not.toHaveProperty('retry-after');
    });
  });
});

describe('rules', () => {
  it('takes effect at once, can be edited and removed by the workspace admin', async () => {
    const rule = await addRule({ scope: 'workspace', window: '1m', maxRequests: 1 });
    expect(await statuses(2)).toEqual([200, 429]);
    expect((await api('PATCH', `${RULES}/${rule.id}`, { maxRequests: 2 })).data.maxRequests).toBe(
      2,
    );
    expect(await statuses(2)).toEqual([200, 429]);
    expect((await api('PATCH', `${RULES}/${rule.id}`, { maxRequests: null })).code).toBe(
      'VALIDATION_ERROR',
    );
    expect((await api('DELETE', `${RULES}/${rule.id}`)).status).toBe(200);
    expect((await chat()).statusCode).toBe(200);
  });

  it('isolates workspaces and protects platform rules', async () => {
    const rule = await addRule({ scope: 'workspace', window: '1m', maxRequests: 5 });
    expect((await api('GET', RULES, undefined, 'session=ok')).status).toBe(403);
    expect(
      (await api('PATCH', `${RULES}/${rule.id}`, { enabled: false }, 'session=other')).status,
    ).toBe(404);
    expect((await api('DELETE', `${RULES}/${rule.id}`, undefined, 'session=other')).status).toBe(
      404,
    );
    expect((await api<unknown[]>('GET', RULES, undefined, 'session=other')).data).toEqual([]);

    const body = { workspaceId: null, scope: 'api_key', window: '1m', maxRequests: 1 };
    expect((await api('POST', '/api/admin/rate-limits', body)).status).toBe(403);
    const platform = await api('POST', '/api/admin/rate-limits', body, 'session=operator');
    expect(platform.status).toBe(201);
    expect((await api('POST', '/api/admin/rate-limits', body, 'session=operator')).code).toBe(
      'LIMIT_EXISTS',
    );
    expect((await api('DELETE', `${RULES}/${platform.data.id}`)).status).toBe(403);
    const visible = await api<RateLimitRuleDto[]>('GET', RULES);
    expect(visible.data.map((r) => r.editable)).toEqual([false, true]);
    // A generous workspace rule does not lift the platform's.
    await addRule({ scope: 'api_key', window: '1m', maxRequests: 50 });
    expect(await statuses(2)).toEqual([200, 429]);
  });

  it('rejects unknown targets and empty rules', async () => {
    for (const rule of [
      { scope: 'member', targetId: 'stranger' },
      { scope: 'model', targetId: 'nope' },
      { scope: 'api_key', targetId: 'foreign' },
    ]) {
      expect((await api('POST', RULES, { ...rule, window: '1m', maxRequests: 1 })).code).toBe(
        'UNKNOWN_LIMIT_TARGET',
      );
    }
    expect((await api('POST', RULES, { scope: 'workspace', window: '1m' })).status).toBe(400);
  });

  it('shows members how much is left, with warning levels', async () => {
    await addRule({ scope: 'member', window: '1d', maxRequests: 10 });
    const percent = async () =>
      (await api<LimitStatusDto[]>('GET', '/api/limits', undefined, 'session=ok')).data[0];
    expect(await percent()).toMatchObject({
      current: 0,
      remaining: 10,
      warning: null,
      resetAt: null,
    });
    await statuses(7);
    expect(await percent()).toMatchObject({ current: 7, percent: 70, warning: 70 });
    await statuses(3);
    expect(await percent()).toMatchObject({
      remaining: 0,
      warning: 100,
      resetAt: '2026-06-02T01:00:00.000Z',
    });
  });
});

describe('Redis failure', () => {
  it('refuses limited requests with 503 and lets unlimited ones pass', async () => {
    const redis = h.app.get(GatewayRedis);
    const original = redis.run.bind(redis);
    redis.run = () => Promise.reject(new Error('down'));
    try {
      expect((await chat()).statusCode).toBe(200);
      await addRule({ scope: 'workspace', window: '1m', maxRequests: 5 });
      h.billing.reset();
      const res = await chat();
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.json()).toMatchObject({ error: { code: 'service_unavailable' } });
      expect(h.billing.authorized).toHaveLength(0);
    } finally {
      redis.run = original;
    }
  });
});
