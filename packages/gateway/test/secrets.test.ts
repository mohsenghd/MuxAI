// Whatever an upstream answers, no piece of the credentials it was called with gets into an error,
// a health check, a connection check or a quota report.
import { crc32 } from 'node:zlib';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { ProviderAdapter, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAnthropicAdapter,
  createBedrockAdapter,
  createGeminiAdapter,
  createOpenAiCompatibleAdapter,
  createSyntheticSubscriptionAdapter,
  createVertexAdapter,
  executeChat,
  UpstreamError,
} from '../src/index.ts';
import { carriesSecret, withoutSecrets } from '../src/secrets.ts';
import { drain, request, route } from './helpers.ts';
import { startMockUpstream } from './mock-upstream.ts';
import type { MockResponse, MockUpstream } from './mock-upstream.ts';

const KEY = `sk-live-${randomBytes(12).toString('hex')}`;
const HALF = KEY.length / 2;
const config = { mode: 'demo' } as const;

let upstream: MockUpstream;
let origin: string;
beforeAll(async () => {
  upstream = await startMockUpstream();
  origin = new URL(upstream.baseUrl).origin;
});
afterAll(() => upstream.close());

const ctx = (extra: Partial<UpstreamContext> = {}): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: origin,
  upstreamModel: 'model',
  credentials: { apiKey: KEY },
  options: {},
  timeoutMs: 2_000,
  requestId: 'req',
  ...extra,
});

async function failure(
  adapter: ProviderAdapter,
  answer: MockResponse,
  context = ctx(),
): Promise<UpstreamError> {
  upstream.enqueue(answer);
  const last = (await drain(adapter.chat!(request(), context))).at(-1);
  if (last?.type !== 'error') throw new Error('expected an error');
  return last.error as UpstreamError;
}

/** Everything the error says, without printing it when the check fails. */
function expectClean(value: unknown, key = KEY): void {
  const { message, stack, cause } = value instanceof Error ? value : {};
  const text = JSON.stringify([value, message, stack, String(cause)]);
  expect(carriesSecret(text, [key])).toBe(false);
}

const openAi = createOpenAiCompatibleAdapter(config);
const synthetic = createSyntheticSubscriptionAdapter(config);

describe('carriesSecret', () => {
  const secret = 'syn_acct1_9f8e7d6c5b4a39281706';
  it.each([
    ['the value', secret],
    ['another case', secret.toUpperCase()],
    ['the part after the last separator', '9f8e7d6c5b4a39281706'],
    ['the first half', secret.slice(0, 15)],
    ['inside other text', `code-${secret}-x`],
    ['Base64', Buffer.from(secret).toString('base64url')],
    ['Base64 of a pair, shifted by one', Buffer.from(`a:${secret}`).toString('base64')],
    ['Base64 shifted by two', Buffer.from(`user:${secret}`).toString('base64')],
  ])('recognises %s', (_name, text) => {
    expect(carriesSecret(text, ['other', secret])).toBe(true);
  });

  it('leaves ordinary codes alone', () => {
    for (const code of ['invalid_api_key', 'rate_limit_exceeded', 'ThrottlingException', 'HTTP'])
      expect(carriesSecret(code, [secret, KEY, ''])).toBe(false);
  });

  it('compares short values as a whole', () => {
    expect(carriesSecret('bad-abcd', ['abcd'])).toBe(true);
    expect(carriesSecret('unknown', ['k'])).toBe(false);
    expect(carriesSecret('k', ['k'])).toBe(true);
  });
});

describe('error answers that repeat the credential', () => {
  it.each([
    ['code', { code: KEY }],
    ['type', { type: KEY }],
    ['status', { status: KEY }],
    ['message', { message: `Authorization: Bearer ${KEY}` }],
    ['param', { param: KEY, message: 'x' }],
    ['code, in upper case', { code: KEY.toUpperCase() }],
    ['code, encoded', { code: Buffer.from(KEY).toString('base64url') }],
    ['code and message, one half each', { code: KEY.slice(0, HALF), message: KEY.slice(HALF) }],
    ['message and code, one half each', { message: KEY.slice(0, HALF), code: KEY.slice(HALF) }],
    ['code and type, one half each', { code: KEY.slice(0, HALF), type: KEY.slice(HALF) }],
  ])('in the field %s', async (_name, error) => {
    for (const adapter of [openAi, synthetic]) {
      const result = await failure(adapter, { status: 500, json: { error } });
      expectClean(result);
      expect(result.detail).toMatch(/^HTTP 500( \[redacted\])?$/);
      expect(result.answeredStatus).toBe(500);
    }
  });

  it('keeps status, classification and waiting time', async () => {
    const json = { error: { code: KEY } };
    const limited = { status: 429, headers: { 'retry-after': '7' }, json };
    expect(await failure(openAi, limited)).toMatchObject({
      attemptResult: 'rate_limited',
      answeredStatus: 429,
      details: { retryAfterSeconds: 7 },
      detail: 'HTTP 429 [redacted]',
    });
    expect(await failure(openAi, { status: 400, json })).toMatchObject({
      code: 'invalid_request',
      failover: false,
    });
    expect(await failure(synthetic, { status: 401, json })).toMatchObject({
      failureClass: 'AUTHENTICATION',
    });
  });

  it('in a response header', async () => {
    const bedrock = ctx({
      credentials: { accessKeyId: 'AKIDEXAMPLEID', secretAccessKey: 'abcdefghijklmnopQRSTUVWX' },
      options: { region: 'us-east-1' },
    });
    const amazon = await failure(
      createBedrockAdapter(config),
      { status: 403, headers: { 'x-amzn-errortype': 'abcdefghijklmnopQRSTUVWX' }, json: {} },
      bedrock,
    );
    expect(amazon.detail).toBe('HTTP 403 [redacted]');

    const quota = (key: string) => ({
      status: 429,
      headers: { 'x-quota-scope': 'group', 'x-quota-key': encodeURIComponent(key) },
      json: { error: { code: 'quota_exceeded' } },
    });
    const echoed = await failure(synthetic, quota(KEY));
    expectClean(echoed);
    expect(echoed).toMatchObject({
      detail: 'HTTP 429 quota_exceeded',
      failureClass: 'QUOTA_EXHAUSTED',
      quotaSignal: { scope: 'group', resetsAt: null },
    });
    expect((await failure(synthetic, quota('minute requests'))).quotaSignal?.key).toBe(
      'minute requests',
    );
  });

  it('inside a stream', async () => {
    const error = { error: { code: KEY, type: KEY, status: KEY } };
    for (const [adapter, data] of [
      [openAi, error],
      [synthetic, error],
      [createGeminiAdapter(config), error],
      [createAnthropicAdapter(config), { type: 'error', ...error }],
    ] as const) {
      const result = await failure(adapter, { steps: [{ data }] });
      expect(result.detail).toBe('error inside stream [redacted]');
      expectClean(result);
    }

    const secret = 'abcdefghijklmnopQRSTUVWX';
    const streamed = await failure(
      createBedrockAdapter(config),
      { steps: [{ bytes: exceptionFrame(secret) }] },
      ctx({
        credentials: { accessKeyId: 'AKIDEXAMPLEID', secretAccessKey: secret },
        options: { region: 'us-east-1' },
      }),
    );
    expect(streamed.detail).toBe('error inside stream [redacted]');
  });

  it('in an answer without a choice', async () => {
    const result = await failure(openAi, {
      headers: { 'content-type': 'application/json' },
      json: { error: { code: KEY } },
    });
    expect(result.detail).toBe('completion without a choice [redacted]');
  });

  it('covers the access token that was fetched for the call, and the signed request for it', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const serviceAccountJson = JSON.stringify({
      client_email: 'robot@project-1.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      project_id: 'project-1',
    });
    const vertex = createVertexAdapter({ ...config, tokenUrl: `${origin}/token` });
    const context = ctx({ credentials: { serviceAccountJson }, options: { location: 'global' } });

    upstream.enqueue({ status: 400, json: { error: { code: 'placeholder' } } });
    await drain(vertex.chat!(request(), context));
    const sent = new URLSearchParams(upstream.requests.at(-1)!.text).get('assertion')!;
    // The header of the assertion is the same for every request.
    const refused = await failure(
      vertex,
      { status: 400, json: { error: { code: sent.split('.')[0]!.slice(0, 40) } } },
      context,
    );
    expect(refused.detail).toBe('token request failed: HTTP 400 [redacted]');

    const token = `ya29.${randomBytes(20).toString('hex')}`;
    upstream.enqueue({ json: { access_token: token, expires_in: 3_600 } });
    const echoed = await failure(
      vertex,
      { status: 500, json: { error: { code: token } } },
      context,
    );
    expect(echoed.detail).toBe('HTTP 500 [redacted]');
    expectClean(echoed, token);
  });
});

describe('checks and reports', () => {
  it('health and connection checks do not repeat it', async () => {
    const answer = { status: 401, json: { error: { code: KEY } } };
    upstream.enqueue(answer);
    expect(await openAi.healthCheck(ctx())).toMatchObject({ detail: 'HTTP 401 [redacted]' });
    upstream.enqueue(answer);
    expect(await synthetic.healthCheck(ctx())).toMatchObject({ detail: 'HTTP 401 [redacted]' });
    upstream.enqueue(answer);
    expect(await synthetic.validateConnection(ctx())).toEqual({
      ok: false,
      detail: 'HTTP 401 [redacted]',
      failureClass: 'AUTHENTICATION',
    });
  });

  it('a usage report that names a window or model like it is refused', async () => {
    const window = { key: 'minute', unit: 'REQUESTS', allowance: 5, consumed: 1, resetsAt: null };
    for (const extra of [{ key: KEY }, { model: KEY }]) {
      upstream.enqueue({
        json: { reportedAt: new Date().toISOString(), windows: [{ ...window, ...extra }] },
      });
      const error: unknown = await synthetic.quotaSnapshot!(ctx()).catch((e: unknown) => e);
      expect(error).toMatchObject({ detail: 'usage window named like a credential' });
      expectClean(error);
    }
  });
});

describe('the router', () => {
  it('clears errors of an adapter that did not do it, before anyone sees them', async () => {
    const seen: UpstreamError[] = [];
    const careless = {
      kind: 'demo',
      async *chat() {
        yield {
          type: 'error',
          error: new UpstreamError('upstream_error', 'Failed.', { detail: `HTTP 500 ${KEY}` }),
        };
      },
      healthCheck: async () => ({ ok: true, latencyMs: 0 }),
    } as unknown as ProviderAdapter;
    const execution = executeChat({
      routes: [route('a', { credentials: { apiKey: KEY } })],
      adapters: new Map([['demo', careless]]),
      requestId: 'req',
      request: request(),
      retry: { maxAttempts: 1 },
      onAttemptFailed: (_attempt, error) => void seen.push(error),
    });
    const events = await drain(execution.events);
    expect(seen.map(({ detail }) => detail)).toEqual(['HTTP 500 [redacted]']);
    expectClean(seen[0]);
    expectClean(events.at(-1));
  });

  it('keeps everything else of the error', () => {
    const error = new UpstreamError('upstream_timeout', 'Slow.', {
      attemptResult: 'timeout',
      reachedProvider: false,
      failover: false,
      affectsHealth: true,
      detail: `HTTP 504 ${KEY}`,
      retryAfterSeconds: 3,
      answeredStatus: 504,
      failureClass: 'NETWORK_TIMEOUT',
      quotaSignal: { scope: 'account', resetsAt: null, key: 'minute' },
    });
    const { detail, stack: _stack, ...rest } = withoutSecrets(error, [KEY]);
    expect(detail).toBe('HTTP 504 [redacted]');
    expect({ ...error, ...rest }).toEqual({ ...error });
    expect(withoutSecrets(error, ['something-else'])).toBe(error);
  });
});

/** One `exception` message of the AWS event stream encoding. */
function exceptionFrame(name: string): Uint8Array {
  const header = (key: string, value: string): Buffer => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([
      Buffer.from([key.length]),
      Buffer.from(key),
      Buffer.from([7]),
      length,
      Buffer.from(value),
    ]);
  };
  const headers = Buffer.concat([
    header(':message-type', 'exception'),
    header(':exception-type', name),
  ]);
  const payload = Buffer.from('{}');
  const total = 16 + headers.length + payload.length;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const crc = (data: Uint8Array): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(crc32(data));
    return out;
  };
  const start = Buffer.concat([prelude, crc(prelude), headers, payload]);
  return Buffer.concat([start, crc(start)]);
}
