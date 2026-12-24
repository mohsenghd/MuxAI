// What the vendor presets of the OpenAI-compatible adapter put on the wire, with the options of the provider
// matrix, against a local mock. No real provider has been called.
import type { ProviderKind, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenAiCompatibleAdapter, ignoredByRoute, PROVIDER_MATRIX } from '../src/index.ts';
import { drain, request, textOf } from './helpers.ts';
import { chunk, DONE, startMockUpstream } from './mock-upstream.ts';
import type { MockUpstream } from './mock-upstream.ts';

let upstream: MockUpstream;
beforeAll(async () => {
  upstream = await startMockUpstream();
});
afterAll(() => upstream.close());

const ALL = ['seed', 'frequency_penalty', 'presence_penalty', 'parallel_tool_calls'];

interface Preset {
  kind: ProviderKind;
  baseUrl: string | null;
  /** Below the base URL of the vendor. */
  healthPath: string;
  auth: [header: string, value: string];
  maxTokens: 'max_tokens' | 'max_completion_tokens';
  usageOption: boolean;
  jsonSchema: boolean;
  dropped: string[];
}
const bearer: Preset['auth'] = ['authorization', 'Bearer secret-key'];
const common = {
  healthPath: '/models',
  auth: bearer,
  maxTokens: 'max_tokens',
  usageOption: true,
  jsonSchema: true,
  dropped: [],
} as const;
const PRESETS: Preset[] = [
  {
    ...common,
    kind: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    jsonSchema: false,
    dropped: ALL,
  },
  { ...common, kind: 'xai', baseUrl: 'https://api.x.ai/v1', dropped: [] },
  {
    ...common,
    kind: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    usageOption: false,
    jsonSchema: false,
    dropped: ['seed'],
  },
  { ...common, kind: 'qwen', baseUrl: null, dropped: [] },
  {
    ...common,
    kind: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    healthPath: '/key',
    dropped: [],
  },
  {
    ...common,
    kind: 'azure_openai',
    baseUrl: null,
    auth: ['api-key', 'secret-key'],
    maxTokens: 'max_completion_tokens',
    dropped: [],
  },
  {
    ...common,
    kind: 'zai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    usageOption: false,
    jsonSchema: false,
    dropped: ALL,
  },
];

describe.each(PRESETS)('$kind preset', (preset) => {
  const { kind } = preset;
  const { options, baseUrl } = PROVIDER_MATRIX[kind];
  const adapter = createOpenAiCompatibleAdapter({ mode: 'demo', kind });
  // The vendor's path stays, only the host is the mock.
  const path = new URL(baseUrl ?? 'https://vendor.test/compatible/v1').pathname.replace(/\/$/, '');
  const ctx = (extra: Partial<UpstreamContext> = {}): UpstreamContext => ({
    providerId: 'p',
    routeId: 'r',
    baseUrl: new URL(upstream.baseUrl).origin + path,
    upstreamModel: 'Vendor/Model-1:beta',
    credentials: { apiKey: 'secret-key' },
    options,
    timeoutMs: 2_000,
    requestId: 'req',
    ...extra,
  });
  const values = {
    seed: 7,
    frequency_penalty: 0.1,
    presence_penalty: 0.2,
    parallel_tool_calls: false,
  };
  const req = request('Hi', {
    tools: [{ name: 't', parameters: { type: 'object' } }],
    maxOutputTokens: 50,
    temperature: 0.5,
    seed: values.seed,
    frequencyPenalty: values.frequency_penalty,
    presencePenalty: values.presence_penalty,
    parallelToolCalls: values.parallel_tool_calls,
  });

  it('has the documented address', () => expect(baseUrl).toBe(preset.baseUrl));

  it('sends the request the vendor documents', async () => {
    upstream.enqueue({ steps: [chunk({ content: 'Hello' }), chunk({}, 'stop'), DONE] });
    expect(textOf(await drain(adapter.chat(req, ctx())))).toBe('Hello');
    const sent = upstream.requests.at(-1)!;
    expect(sent.path).toBe(`${path}/chat/completions`);
    expect(sent.headers[preset.auth[0]]).toBe(preset.auth[1]);
    if (preset.auth !== bearer) expect(sent.headers.authorization).toBeUndefined();
    const expected: Record<string, unknown> = {
      model: 'Vendor/Model-1:beta',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
      tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object' } } }],
      temperature: 0.5,
      [preset.maxTokens]: 50,
      ...(preset.usageOption ? { stream_options: { include_usage: true } } : {}),
      ...Object.fromEntries(
        Object.entries(values).filter(([name]) => !preset.dropped.includes(name)),
      ),
    };
    expect(sent.body).toEqual(expected);
    // The caller is told what was left out.
    expect(ignoredByRoute(req, { providerKind: kind, options }).sort()).toEqual(
      [...preset.dropped].sort(),
    );
  });

  it(preset.jsonSchema ? 'sends a JSON schema' : 'refuses a JSON schema unsent', async () => {
    const before = upstream.requests.length;
    const responseFormat = { type: 'json_schema', schema: { type: 'object' } } as const;
    if (preset.jsonSchema) upstream.enqueue({ steps: [chunk({}, 'stop')] });
    const events = await drain(adapter.chat(request('Hi', { responseFormat }), ctx()));
    if (preset.jsonSchema) {
      expect(upstream.requests.at(-1)?.body.response_format).toEqual({
        type: 'json_schema',
        json_schema: { name: 'response', schema: { type: 'object' } },
      });
      return;
    }
    expect(events).toMatchObject([
      {
        type: 'error',
        error: { code: 'capability_unsupported', reachedProvider: false, failover: true },
      },
    ]);
    expect(upstream.requests).toHaveLength(before);
    // JSON mode is documented by both, and an operator can switch the schema on.
    for (const [format, extra] of [
      [{ type: 'json_object' }, {}],
      [responseFormat, { options: { ...options, jsonSchema: true } }],
    ] as const) {
      upstream.enqueue({ steps: [chunk({}, 'stop')] });
      await drain(adapter.chat(request('Hi', { responseFormat: format }), ctx(extra)));
      expect(upstream.requests.at(-1)?.body.response_format).toMatchObject({ type: format.type });
    }
  });

  it('checks a free endpoint and fails without a key', async () => {
    upstream.enqueue({ json: { data: [] } });
    expect(await adapter.healthCheck(ctx())).toMatchObject({ ok: true });
    expect(upstream.requests.at(-1)).toMatchObject({
      method: 'GET',
      path: `${path}${preset.healthPath}`,
      headers: { [preset.auth[0]]: preset.auth[1] },
    });
    const events = await drain(adapter.chat(request(), ctx({ credentials: {} })));
    expect(events).toMatchObject([{ type: 'error', error: { code: 'provider_not_configured' } }]);
  });
});

it('drops sampling parameters a route lists, and reports them', async () => {
  const options = { omitParameters: ['temperature', 'top_p'] };
  const adapter = createOpenAiCompatibleAdapter({ mode: 'demo', kind: 'azure_openai' });
  const req = request('Hi', { temperature: 1, topP: 0.5 });
  upstream.enqueue({ steps: [chunk({}, 'stop')] });
  await drain(
    adapter.chat(req, {
      providerId: 'p',
      routeId: 'r',
      baseUrl: upstream.baseUrl,
      upstreamModel: 'm',
      credentials: { apiKey: 'k' },
      options,
      timeoutMs: 2_000,
      requestId: 'req',
    }),
  );
  expect(Object.keys(upstream.requests.at(-1)!.body)).toEqual([
    'model',
    'messages',
    'stream',
    'stream_options',
  ]);
  expect(ignoredByRoute(req, { providerKind: 'azure_openai', options })).toEqual([
    'temperature',
    'top_p',
  ]);
});
