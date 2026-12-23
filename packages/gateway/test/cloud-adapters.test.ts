// Bedrock, Vertex AI and Gemini speech against a local mock, with payloads from the vendors' documentation
// (sources in the adapter files). No real provider has been called.
import { createHash, createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { CanonicalChatRequest, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signAws } from '../src/adapters/aws-sigv4.ts';
import {
  createBedrockAdapter,
  createGeminiAdapter,
  createVertexAdapter,
  ignoredByRoute,
  normalizeBedrockUsage,
} from '../src/index.ts';
import { drain, request, textOf } from './helpers.ts';
import { startMockUpstream } from './mock-upstream.ts';
import type { MockStep, MockUpstream } from './mock-upstream.ts';

let upstream: MockUpstream;
let origin: string;
beforeAll(async () => {
  upstream = await startMockUpstream();
  origin = new URL(upstream.baseUrl).origin;
});
afterAll(() => upstream.close());

const ctx = (extra: Partial<UpstreamContext>): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: origin,
  upstreamModel: 'upstream-model',
  credentials: {},
  options: {},
  timeoutMs: 2_000,
  requestId: 'req',
  ...extra,
});

const conversation: Partial<CanonicalChatRequest> = {
  messages: [
    { role: 'system', content: 'Be brief.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Look' },
        { type: 'image', base64: 'QUJD', mediaType: 'image/jpeg' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'a', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'tool_call', id: 'b', name: 'time', arguments: '' },
      ],
    },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'a', content: '18' }] },
    {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'b', content: 'down', isError: true }],
    },
  ],
  tools: [{ name: 'weather', description: 'Weather', parameters: { type: 'object' } }],
};

describe('AWS Signature Version 4', () => {
  // The published example credentials of the AWS test suite, case "get-vanilla".
  it('produces the signature of the AWS test suite', () => {
    const headers = signAws(
      { method: 'GET', url: new URL('https://example.amazonaws.com/') },
      {
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      },
      { region: 'us-east-1', service: 'service' },
      new Date('2015-08-30T12:36:00Z'),
    );
    expect(headers).toEqual({
      'x-amz-date': '20150830T123600Z',
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    });
  });
});

describe('Bedrock adapter', () => {
  const adapter = createBedrockAdapter({ mode: 'demo' });
  const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'aws-secret' };
  const bedrock = (extra: Partial<UpstreamContext> = {}): UpstreamContext =>
    ctx({
      credentials,
      options: { region: 'eu-west-1' },
      upstreamModel: 'anthropic.claude-v1:0',
      ...extra,
    });

  /** One message of application/vnd.amazon.eventstream. */
  function frame(headers: Record<string, string>, payload: unknown): Buffer {
    const encoded = Buffer.concat(
      Object.entries(headers).map(([name, value]) => {
        const head = Buffer.from([name.length, ...Buffer.from(name), 7, 0, 0]);
        head.writeUInt16BE(Buffer.byteLength(value), head.length - 2);
        return Buffer.concat([head, Buffer.from(value)]);
      }),
    );
    const body = Buffer.from(JSON.stringify(payload));
    const message = Buffer.alloc(16 + encoded.length + body.length);
    message.writeUInt32BE(message.length, 0);
    message.writeUInt32BE(encoded.length, 4);
    message.writeUInt32BE(crc32(message.subarray(0, 8)), 8);
    encoded.copy(message, 12);
    body.copy(message, 12 + encoded.length);
    message.writeUInt32BE(crc32(message.subarray(0, -4)), message.length - 4);
    return message;
  }
  const event = (type: string, payload: unknown): Buffer =>
    frame(
      { ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' },
      payload,
    );
  const run = async (
    steps: MockStep[] | Buffer[],
    req: CanonicalChatRequest = request(),
    extra: Partial<UpstreamContext> = {},
  ) => {
    upstream.enqueue({
      headers: { 'content-type': 'application/vnd.amazon.eventstream' },
      steps: steps.map((step) => (Buffer.isBuffer(step) ? { bytes: step } : step)),
    });
    const events = await drain(adapter.chat(req, bedrock(extra)));
    return { events, sent: upstream.requests.at(-1)! };
  };
  const stop = event('messageStop', { stopReason: 'end_turn' });
  const text = (value: string): Buffer =>
    event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: value } });

  it('streams text, reasoning and tool calls, and reads the usage after the end', async () => {
    const all = Buffer.concat([
      event('messageStart', { role: 'assistant' }),
      event('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { reasoningContent: { text: 'hm' } },
      }),
      event('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { reasoningContent: { signature: 'x' } },
      }),
      event('contentBlockStop', { contentBlockIndex: 0 }),
      event('contentBlockDelta', { contentBlockIndex: 1, delta: { text: 'سلام' } }),
      event('contentBlockStop', { contentBlockIndex: 1 }),
      event('contentBlockStart', {
        contentBlockIndex: 2,
        start: { toolUse: { toolUseId: 'tooluse_1', name: 'weather' } },
      }),
      event('contentBlockDelta', {
        contentBlockIndex: 2,
        delta: { toolUse: { input: '{"city":"Paris"}' } },
      }),
      event('contentBlockStop', { contentBlockIndex: 2 }),
      event('contentBlockStart', {
        contentBlockIndex: 3,
        start: { toolUse: { toolUseId: 'tooluse_2', name: 'time' } },
      }),
      event('contentBlockStop', { contentBlockIndex: 3 }),
      event('messageStop', { stopReason: 'tool_use' }),
      event('metadata', {
        usage: { inputTokens: 47, outputTokens: 20, totalTokens: 67 },
        metrics: { latencyMs: 100 },
      }),
    ]);
    // Message borders and network chunks have nothing to do with each other.
    const pieces: MockStep[] = [];
    for (let at = 0; at < all.length; at += 97)
      pieces.push({ bytes: all.subarray(at, at + 97) }, { waitMs: 1 });
    const { events, sent } = await run(pieces);
    expect(events).toEqual([
      { type: 'reasoning_delta', text: 'hm' },
      { type: 'text_delta', text: 'سلام' },
      { type: 'tool_call_delta', index: 0, id: 'tooluse_1', name: 'weather' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"city":"Paris"}' },
      { type: 'tool_call_delta', index: 1, id: 'tooluse_2', name: 'time' },
      { type: 'tool_call_delta', index: 1, argumentsDelta: '{}' },
      { type: 'finish', reason: 'tool_calls' },
      {
        type: 'usage',
        usage: expect.objectContaining({ inputTokens: 47, outputTokens: 20, source: 'provider' }),
      },
    ]);
    expect(sent.path).toBe('/model/anthropic.claude-v1%3A0/converse-stream');
  });

  it('signs what it sends, with the path encoded twice and the session token included', async () => {
    const { sent } = await run([stop], request('Hi'), {
      credentials: { ...credentials, sessionToken: 'session' },
    });
    const date = String(sent.headers['x-amz-date']);
    const scope = `${date.slice(0, 8)}/eu-west-1/bedrock/aws4_request`;
    const names = 'content-type;host;x-amz-date;x-amz-security-token';
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    // Written out by hand, so that it does not repeat the code under test.
    const canonical = `POST
/model/anthropic.claude-v1%253A0/converse-stream

content-type:application/json
host:${new URL(origin).host}
x-amz-date:${date}
x-amz-security-token:session

${names}
${hash(sent.text)}`;
    let key: Buffer = Buffer.from('AWS4aws-secret');
    for (const part of [
      ...scope.split('/'),
      `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(canonical)}`,
    ])
      key = createHmac('sha256', key).update(part).digest();
    expect(sent.headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/${scope}, SignedHeaders=${names}, Signature=${key.toString('hex')}`,
    );
    expect(JSON.stringify([sent.headers, sent.text])).not.toContain('aws-secret');
  });

  it('translates a tool conversation', async () => {
    const { sent } = await run(
      [stop],
      request('', {
        ...conversation,
        toolChoice: { name: 'weather' },
        maxOutputTokens: 9,
        temperature: 1.5,
        stop: ['END'],
        reasoningEffort: 'high',
        responseFormat: { type: 'json_schema', name: 'answer', schema: { type: 'object' } },
      }),
    );
    expect(sent.body).toEqual({
      system: [{ text: 'Be brief.' }],
      messages: [
        {
          role: 'user',
          content: [{ text: 'Look' }, { image: { format: 'jpeg', source: { bytes: 'QUJD' } } }],
        },
        {
          role: 'assistant',
          content: [
            { toolUse: { toolUseId: 'a', name: 'weather', input: { city: 'Paris' } } },
            { toolUse: { toolUseId: 'b', name: 'time', input: {} } },
          ],
        },
        {
          role: 'user',
          content: [
            { toolResult: { toolUseId: 'a', content: [{ text: '18' }] } },
            { toolResult: { toolUseId: 'b', content: [{ text: 'down' }], status: 'error' } },
          ],
        },
      ],
      inferenceConfig: { maxTokens: 9, temperature: 1, stopSequences: ['END'] },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: 'weather',
              description: 'Weather',
              inputSchema: { json: { type: 'object' } },
            },
          },
        ],
        toolChoice: { tool: { name: 'weather' } },
      },
      outputConfig: {
        effort: 'high',
        textFormat: {
          type: 'json_schema',
          structure: { jsonSchema: { name: 'answer', schema: '{"type":"object"}' } },
        },
      },
    });
  });

  it('refuses what Converse cannot express, and reports dropped parameters', async () => {
    const before = upstream.requests.length;
    for (const extra of [
      { ...conversation, toolChoice: 'none' },
      { responseFormat: { type: 'json_object' } },
      { messages: [{ role: 'user', content: [{ type: 'image', url: 'https://e.test/a.png' }] }] },
    ] as Partial<CanonicalChatRequest>[]) {
      expect(await drain(adapter.chat(request('', extra), bedrock()))).toMatchObject([
        { type: 'error', error: { code: 'capability_unsupported', reachedProvider: false } },
      ]);
    }
    expect(upstream.requests).toHaveLength(before);
    const unused = { tools: conversation.tools!, toolChoice: 'none' } as const;
    expect((await run([stop], request('Hi', unused))).sent.body).toEqual({
      messages: [{ role: 'user', content: [{ text: 'Hi' }] }],
    });
    const req = request('Hi', { seed: 1, presencePenalty: 1, reasoningEffort: 'minimal' });
    expect(ignoredByRoute(req, { providerKind: 'bedrock', options: {} })).toEqual([
      'seed',
      'presence_penalty',
      'reasoning_effort',
    ]);
  });

  it('maps stop reasons', async () => {
    const reason = async (stopReason: string) =>
      (await run([text('x'), event('messageStop', { stopReason })])).events.at(-1);
    expect(await reason('max_tokens')).toEqual({ type: 'finish', reason: 'length' });
    expect(await reason('stop_sequence')).toEqual({ type: 'finish', reason: 'stop' });
    expect(await reason('guardrail_intervened')).toEqual({
      type: 'finish',
      reason: 'content_filter',
    });
    expect(await reason('malformed_tool_use')).toMatchObject({
      type: 'error',
      error: { detail: 'stop reason malformed_tool_use' },
    });
  });

  it('turns failures into errors that carry no upstream text', async () => {
    const http = async (status: number, type: string) => {
      upstream.enqueue({
        status,
        headers: { 'x-amzn-errortype': `aws.bedrock#${type}:http://internal.amazon.com/` },
        json: { message: 'secret detail' },
      });
      const [last] = await drain(adapter.chat(request(), bedrock()));
      expect(JSON.stringify(last)).not.toContain('secret');
      return last;
    };
    expect(await http(429, 'ThrottlingException')).toMatchObject({
      error: { attemptResult: 'rate_limited', failover: true },
    });
    expect(await http(400, 'ThrottlingException')).toMatchObject({
      error: { attemptResult: 'rate_limited', failover: true },
    });
    expect(await http(400, 'ValidationException')).toMatchObject({
      error: { code: 'invalid_request', failover: false, detail: 'HTTP 400 ValidationException' },
    });
    expect(await http(403, 'AccessDeniedException')).toMatchObject({
      error: { code: 'upstream_error', detail: 'HTTP 403 AccessDeniedException' },
    });

    upstream.enqueue({ status: 400, json: { __type: 'com.amazon#ThrottlingException' } });
    expect(await drain(adapter.chat(request(), bedrock()))).toMatchObject([
      { error: { attemptResult: 'rate_limited' } },
    ]);

    const exception = (type: string) =>
      frame({ ':message-type': 'exception', ':exception-type': type }, { message: 'secret' });
    const inside = await run([text('Hel'), exception('modelStreamErrorException')]);
    expect(textOf(inside.events)).toBe('Hel');
    expect(inside.events.at(-1)).toMatchObject({
      error: { detail: 'error inside stream modelStreamErrorException' },
    });
    expect((await run([exception('throttlingException')])).events).toMatchObject([
      { error: { attemptResult: 'rate_limited' } },
    ]);
  });

  it('refuses damaged, cut and unfinished streams', async () => {
    const damaged = text('Hello');
    damaged[damaged.length - 6]! ^= 1;
    const prelude = text('Hello');
    prelude[1]! ^= 1;
    for (const [steps, detail] of [
      [[damaged], 'event stream message checksum'],
      [[prelude], 'event stream prelude checksum'],
      [[text('Hello').subarray(0, 30)], 'event stream ended inside a message'],
      [[event('messageStart', {})], 'stream closed before a finish reason'],
    ] as const) {
      expect((await run([...steps])).events).toMatchObject([
        { type: 'error', error: { code: 'upstream_error', detail } },
      ]);
    }
  });

  it('checks a free endpoint, and needs keys and a region', async () => {
    upstream.enqueue({ json: { asyncInvokeSummaries: [] } });
    expect(await adapter.healthCheck(bedrock())).toMatchObject({ ok: true });
    expect(upstream.requests.at(-1)).toMatchObject({
      method: 'GET',
      path: '/async-invoke?maxResults=1',
      headers: { authorization: expect.stringContaining('/eu-west-1/bedrock/aws4_request') },
    });
    for (const [extra, detail] of [
      [{ credentials: { accessKeyId: 'x' } }, 'missing secretAccessKey credential'],
      [{ options: {} }, 'missing region'],
    ] as const) {
      expect(await drain(adapter.chat(request(), bedrock(extra)))).toMatchObject([
        { error: { code: 'provider_not_configured', detail, reachedProvider: false } },
      ]);
      expect(await adapter.healthCheck(bedrock(extra))).toMatchObject({ ok: false, detail });
    }
  });

  it('normalizes usage without overlap', () => {
    expect(
      normalizeBedrockUsage({
        inputTokens: 10,
        cacheReadInputTokens: 20,
        cacheWriteInputTokens: 30,
        outputTokens: 40,
        totalTokens: 100,
      }),
    ).toMatchObject({
      inputTokens: 10,
      cachedInputTokens: 20,
      cacheWriteTokens: 30,
      outputTokens: 40,
    });
    expect(normalizeBedrockUsage({ outputTokens: 1 })).toBeNull();
  });
});

describe('Vertex AI adapter', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const account = (extra: object = {}): string =>
    JSON.stringify({
      type: 'service_account',
      project_id: 'my-project',
      private_key_id: 'kid-1',
      private_key: pem,
      client_email: 'mux@my-project.iam.gserviceaccount.com',
      token_uri: 'https://attacker.test/token',
      ...extra,
    });
  const create = () => createVertexAdapter({ mode: 'demo', tokenUrl: `${origin}/token` });
  const vertex = (extra: Partial<UpstreamContext> = {}): UpstreamContext =>
    ctx({
      baseUrl: `${origin}/v1`,
      credentials: { serviceAccountJson: account() },
      upstreamModel: 'gemini-x',
      ...extra,
    });
  const token = (value: string, expires_in = 3_600) =>
    upstream.enqueue({ json: { access_token: value, token_type: 'Bearer', expires_in } });
  const answer = (): void =>
    upstream.enqueue({
      steps: [
        {
          data: {
            candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
          },
        },
      ],
    });

  it('exchanges a signed assertion for a token, once, and calls the model', async () => {
    const adapter = create();
    const from = upstream.requests.length;
    token('ya29.first');
    answer();
    answer();
    expect(await drain(adapter.chat(request(), vertex()))).toEqual([
      { type: 'text_delta', text: 'Hi' },
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: expect.objectContaining({ inputTokens: 8, outputTokens: 2 }) },
    ]);
    await drain(adapter.chat(request(), vertex()));
    const [exchange, first, second, ...rest] = upstream.requests.slice(from);
    expect(rest).toEqual([]);
    expect(exchange).toMatchObject({
      method: 'POST',
      path: '/token',
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' },
    });
    const [header, claims, signature] = String(exchange!.body.assertion).split('.');
    const decode = (part = ''): Record<string, unknown> =>
      JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' });
    const { iat, exp, ...claim } = decode(claims);
    expect(claim).toEqual({
      iss: 'mux@my-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(Number(exp) - Number(iat)).toBe(3_600);
    expect(
      createVerify('sha256')
        .update(`${header}.${claims}`)
        .verify(publicKey, signature ?? '', 'base64url'),
    ).toBe(true);
    for (const sent of [first, second]) {
      expect(sent).toMatchObject({
        path: '/v1/projects/my-project/locations/global/publishers/google/models/gemini-x:streamGenerateContent?alt=sse',
        headers: { authorization: 'Bearer ya29.first' },
      });
      expect(sent!.headers['x-goog-api-key']).toBeUndefined();
    }
  });

  it('asks again when the token runs out or is refused, and keeps accounts apart', async () => {
    const adapter = create();
    const bearer = async (extra: Partial<UpstreamContext> = {}) => {
      await drain(adapter.chat(request(), vertex(extra)));
      return upstream.requests.at(-1)?.headers.authorization;
    };
    token('short', 60);
    answer();
    expect(await bearer()).toBe('Bearer short');
    token('second');
    answer();
    expect(await bearer()).toBe('Bearer second');
    token('other');
    answer();
    const other = { serviceAccountJson: account({ client_email: 'b@x.test' }) };
    expect(await bearer({ credentials: other })).toBe('Bearer other');
    upstream.enqueue({ status: 401, json: { error: { status: 'UNAUTHENTICATED' } } });
    expect(await bearer()).toBe('Bearer second');
    token('third');
    answer();
    expect(await bearer()).toBe('Bearer third');
  });

  it('takes project and location from the options', async () => {
    const adapter = create();
    token('t');
    answer();
    const options = { project: 'example.com:other', location: 'europe-west1' };
    await drain(adapter.chat(request(), vertex({ options })));
    expect(upstream.requests.at(-1)?.path).toContain(
      '/projects/example.com%3Aother/locations/europe-west1/',
    );
  });

  it('never blames the customer for a failed token request and never shows the key', async () => {
    upstream.enqueue({
      status: 400,
      json: { error: 'invalid_grant', error_description: 'secret' },
    });
    const refused = await drain(create().chat(request(), vertex()));
    expect(refused).toMatchObject([
      {
        type: 'error',
        error: {
          code: 'upstream_error',
          failover: true,
          reachedProvider: false,
          detail: 'token request failed: HTTP 400',
        },
      },
    ]);
    const before = upstream.requests.length;
    for (const serviceAccountJson of [
      'not json with SECRET',
      '{}',
      account({ private_key: 'SECRET' }),
    ]) {
      const events = await drain(
        create().chat(request(), vertex({ credentials: { serviceAccountJson } })),
      );
      expect(events).toMatchObject([
        {
          error: {
            code: 'provider_not_configured',
            detail: 'serviceAccountJson is not a service account key',
          },
        },
      ]);
      const [event] = events;
      expect(event?.type === 'error' && event.error.cause).toBeFalsy();
    }
    expect(upstream.requests).toHaveLength(before);
  });

  it('checks a free endpoint', async () => {
    const adapter = create();
    token('t');
    upstream.enqueue({ json: {} });
    expect(await adapter.healthCheck(vertex())).toMatchObject({ ok: true });
    expect(upstream.requests.at(-1)?.path).toBe(
      '/v1/projects/my-project/locations/global/endpoints?pageSize=1',
    );
    expect(await adapter.healthCheck(vertex({ credentials: {} }))).toMatchObject({
      ok: false,
      detail: 'missing serviceAccountJson credential',
    });
  });

  it('uses the location of a regional address', async () => {
    const paths: string[] = [];
    // The lookup refuses every address, so nothing leaves the machine; the detail tells how far it came.
    const adapter = createVertexAdapter({
      mode: 'live',
      lookup: (host) => {
        paths.push(host);
        return Promise.reject(new Error('blocked by the test'));
      },
    });
    const [event] = await drain(
      adapter.chat(
        request(),
        vertex({ baseUrl: 'https://europe-west1-aiplatform.googleapis.com/v1' }),
      ),
    );
    expect(event).toMatchObject({ type: 'error', error: { reachedProvider: false } });
    expect(paths).toEqual(['europe-west1-aiplatform.googleapis.com']);
  });
});

describe('Gemini speech', () => {
  const adapter = createGeminiAdapter({ mode: 'demo' });
  const gemini = (): UpstreamContext =>
    ctx({ credentials: { apiKey: 'secret-key' }, upstreamModel: 'gemini-tts' });
  /** 24 kHz, mono, 16 bit. */
  function wav(seconds: number, claimed = seconds): Buffer {
    const file = Buffer.alloc(44 + seconds * 48_000);
    file.write('RIFF', 0, 'latin1');
    file.write('WAVEfmt ', 8, 'latin1');
    file.writeUInt32LE(16, 16);
    file.writeUInt32LE(48_000, 28);
    file.write('data', 36, 'latin1');
    file.writeUInt32LE(claimed * 48_000, 40);
    return file;
  }
  const reply = (data: Buffer) =>
    upstream.enqueue({
      json: {
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: 'audio/wav', data: data.toString('base64') } }],
            },
            finishReason: 'STOP',
          },
        ],
      },
    });

  it('returns the WAV file and its measured length', async () => {
    reply(wav(2));
    const result = await adapter.media!(
      { type: 'speech', model: 'm', text: 'Have a wonderful day!', voice: 'Puck' },
      gemini(),
    );
    expect(result).toMatchObject({
      demo: false,
      files: [{ mediaType: 'audio/wav' }],
      usage: { audioSeconds: 2, requests: 1, outputTokens: 0, source: 'provider' },
    });
    expect(result.files[0]?.data.byteLength).toBe(96_044);
    expect(upstream.requests.at(-1)).toMatchObject({
      path: '/models/gemini-tts:generateContent',
      headers: { 'x-goog-api-key': 'secret-key' },
      body: {
        contents: [{ role: 'user', parts: [{ text: 'Have a wonderful day!' }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { voice: 'Puck' } },
        },
      },
    });
  });

  it('does not believe the length in the header, and refuses other content', async () => {
    const speech = { type: 'speech', model: 'm', text: 'a' } as const;
    reply(wav(1, 500));
    expect((await adapter.media!(speech, gemini())).usage.audioSeconds).toBe(1);
    for (const data of [Buffer.from('raw samples, no header'), wav(1).subarray(0, 36)]) {
      reply(data);
      await expect(adapter.media!(speech, gemini())).rejects.toMatchObject({
        code: 'upstream_error',
      });
    }
    upstream.enqueue({ json: { candidates: [{ finishReason: 'SAFETY' }] } });
    await expect(adapter.media!(speech, gemini())).rejects.toMatchObject({
      detail: 'no audio data',
    });
    const image = { type: 'image', model: 'm', prompt: 'a', count: 1 } as const;
    await expect(adapter.media!(image, gemini())).rejects.toMatchObject({
      code: 'capability_unsupported',
      reachedProvider: false,
    });
  });
});
