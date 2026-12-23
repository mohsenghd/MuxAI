import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingError, GatewayError } from '@muxai/contracts';
import type { ChatMessageDto, ConversationDetailDto, ConversationDto, StudioContextDto } from '@muxai/contracts';
import { billingToGatewayError } from '@muxai/gateway';
import { answerWith, events, pdf, refuse, signIn, stallAfter, stallThenSettle, startStudio, waitFor, type Harness, type User } from './harness.ts';

const PORT = 4130;
const BASE = '/api/studio';

let t: Harness;
let alice: User;
let sameWorkspace: User;
let otherWorkspace: User;

beforeAll(async () => {
  t = await startStudio();
  alice = await signIn(t);
  sameWorkspace = await signIn(t, alice.workspaceId);
  otherWorkspace = await signIn(t);
});
afterAll(async () => {
  await t.app.close();
});
beforeEach(() => t.gateway.reset());

async function newConversation(user: User = alice, model = 'muxai-demo-small'): Promise<string> {
  const res = await user.call('POST', `${BASE}/conversations`, { model });
  expect(res.statusCode).toBe(201);
  return res.json<{ data: ConversationDto }>().data.id;
}

async function detail(id: string, user: User = alice): Promise<ConversationDetailDto> {
  const res = await user.call('GET', `${BASE}/conversations/${id}`);
  expect(res.statusCode).toBe(200);
  return res.json<{ data: ConversationDetailDto }>().data;
}

const send = (id: string, text: string, user: User = alice, extra: object = {}) =>
  user.call('POST', `${BASE}/conversations/${id}/messages`, { text, ...extra });

const lastMessage = async (id: string): Promise<ChatMessageDto> => (await detail(id)).messages.at(-1)!;

describe('conversations', () => {
  it('creates, lists, renames and deletes', async () => {
    const id = await newConversation();
    const list = await alice.call('GET', `${BASE}/conversations`);
    expect(list.json<{ data: ConversationDto[] }>().data.map((c) => c.id)).toContain(id);

    const renamed = await alice.call('PATCH', `${BASE}/conversations/${id}`, {
      title: 'Quarterly plan',
      systemInstructions: 'Answer briefly',
    });
    expect(renamed.json<{ data: ConversationDto }>().data).toMatchObject({
      title: 'Quarterly plan',
      systemInstructions: 'Answer briefly',
    });

    expect((await alice.call('DELETE', `${BASE}/conversations/${id}`)).statusCode).toBe(200);
    expect((await alice.call('GET', `${BASE}/conversations/${id}`)).statusCode).toBe(404);
  });

  it('refuses state changes without the CSRF token', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: `${BASE}/conversations`,
      headers: { cookie: alice.cookie, origin: t.env.WEB_ORIGIN },
      payload: { model: 'muxai-demo-small' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('is 404 for another user of the workspace and for another workspace, on every route', async () => {
    const id = await newConversation();
    await send(id, 'private question');
    const attachment = await alice.upload(id, 'a.txt', Buffer.from('secret'));
    const attachmentId = attachment.json<{ data: { id: string } }>().data.id;
    t.gateway.reset();

    for (const intruder of [sameWorkspace, otherWorkspace]) {
      const attempts = await Promise.all([
        intruder.call('GET', `${BASE}/conversations/${id}`),
        intruder.call('PATCH', `${BASE}/conversations/${id}`, { title: 'mine now' }),
        intruder.call('DELETE', `${BASE}/conversations/${id}`),
        send(id, 'read it to me', intruder),
        intruder.call('POST', `${BASE}/conversations/${id}/regenerate`, {}),
        intruder.upload(id, 'b.txt', Buffer.from('x')),
        intruder.call('DELETE', `${BASE}/attachments/${attachmentId}`),
      ]);
      expect(attempts.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404, 404]);
      const list = await intruder.call('GET', `${BASE}/conversations`);
      expect(list.json<{ data: ConversationDto[] }>().data).toEqual([]);
      // An attachment of someone else cannot be sent through one's own conversation either.
      const own = await newConversation(intruder);
      expect((await send(own, 'hi', intruder, { attachmentIds: [attachmentId] })).statusCode).toBe(404);
    }
    expect(t.gateway.calls).toHaveLength(0);
    expect((await detail(id)).messages).toHaveLength(2);
  });
});

describe('sending', () => {
  it('streams the answer and stores usage and the charged amount', async () => {
    const id = await newConversation();
    const res = await send(id, 'What is MuxAI?');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const stream = events(res.body);
    expect(stream.map((e) => e.type)).toEqual(['started', 'delta', 'delta', 'usage', 'finish']);
    expect(stream[3]).toMatchObject({ charged: '0.000123456', usage: { inputTokens: 11, outputTokens: 7 } });
    expect(res.body).not.toContain('route_secret');

    const conversation = await detail(id);
    expect(conversation.title).toBe('What is MuxAI?');
    expect(conversation.messages).toMatchObject([
      { role: 'user', text: 'What is MuxAI?', status: 'COMPLETE' },
      { role: 'assistant', text: 'Hello world', status: 'COMPLETE', charged: '0.000123456', demo: true },
    ]);
    const row = await t.db.studioMessage.findFirstOrThrow({ where: { conversationId: id, role: 'ASSISTANT' } });
    expect(row.chargedNanoUsd).toBe(123_456n);
    expect(row.requestId).toBeNull();
  });

  it('always spends subscription allowance, with a fresh request id per attempt', async () => {
    const id = await newConversation();
    await send(id, 'one');
    await alice.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    await alice.call('POST', `${BASE}/temporary/messages`, { model: 'muxai-demo-small', messages: [{ role: 'user', text: 'x' }] });
    await alice.call('POST', `${BASE}/playground/run`, { model: 'muxai-demo-small', prompt: 'x' });
    await alice.call('POST', `${BASE}/playground/estimate`, { model: 'muxai-demo-small', prompt: 'x' });

    expect(t.gateway.calls.map((c) => c.options.funding)).toEqual(Array(4).fill('subscription'));
    expect(t.gateway.estimates.map((e) => e.funding)).toEqual(['subscription']);
    expect(new Set(t.gateway.calls.map((c) => c.options.requestId)).size).toBe(4);
    expect(t.gateway.calls.map((c) => c.options.surface)).toEqual([
      'studio_chat',
      'studio_chat',
      'studio_chat',
      'studio_playground',
    ]);
    expect(t.gateway.calls[0]!.principal).toMatchObject({ kind: 'session', workspaceId: alice.workspaceId });
  });

  it('sends system instructions and the earlier turns to the model', async () => {
    const id = await newConversation();
    await alice.call('PATCH', `${BASE}/conversations/${id}`, { systemInstructions: 'Be terse' });
    await send(id, 'first');
    await send(id, 'second');
    expect(t.gateway.calls[1]!.request.messages).toEqual([
      { role: 'system', content: 'Be terse' },
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ]);
  });

  it('keeps a partial answer when the client stops', async () => {
    await t.app.listen({ port: PORT, host: '127.0.0.1' });
    const id = await newConversation();
    t.gateway.script = stallAfter('Half of an ans');
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${PORT}${BASE}/conversations/${id}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: alice.cookie,
        origin: t.env.WEB_ORIGIN,
        'x-muxai-csrf': alice.csrf,
      },
      body: JSON.stringify({ text: 'long one' }),
      signal: stop.signal,
    });
    const reader = res.body!.getReader();
    let seen = '';
    while (!seen.includes('Half of an ans')) seen += new TextDecoder().decode((await reader.read()).value);

    // While it streams, a second turn in the same conversation is refused.
    const busy = await send(id, 'again');
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: { code: 'CONVERSATION_BUSY' } });

    stop.abort();
    await waitFor(async () => (await lastMessage(id)).status !== 'STREAMING');
    expect(t.gateway.calls[0]!.options.signal?.aborted).toBe(true);
    expect(await lastMessage(id)).toMatchObject({ status: 'PARTIAL', text: 'Half of an ans', errorCode: null, charged: null });
    expect((await detail(id)).messages).toHaveLength(2);
  });

  it('stores the charge that is reported after the client has stopped', async () => {
    const id = await newConversation();
    t.gateway.script = stallThenSettle('Partial', 4_200n);
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${PORT}${BASE}/conversations/${id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie, origin: t.env.WEB_ORIGIN, 'x-muxai-csrf': alice.csrf },
      body: JSON.stringify({ text: 'stop me' }),
      signal: stop.signal,
    });
    const reader = res.body!.getReader();
    let seen = '';
    while (!seen.includes('Partial')) seen += new TextDecoder().decode((await reader.read()).value);
    stop.abort();
    await waitFor(async () => (await lastMessage(id)).status !== 'STREAMING');
    expect(await lastMessage(id)).toMatchObject({ status: 'PARTIAL', charged: '0.000004200' });
  });

  it('leaves out the oldest turns when the model window is too small, and says so', async () => {
    const roomy = t.gateway.models;
    t.gateway.models = roomy.map((m) => ({ ...m, contextWindow: 2_000, maxOutputTokens: 500 }));
    const id = await newConversation();
    const long = (mark: string) => `${mark} ${'word '.repeat(320)}`;
    t.gateway.script = answerWith('ok');
    await send(id, long('first'));
    await send(id, long('second'));
    await send(id, long('third'));
    const res = await send(id, long('fourth'));
    const sent = JSON.stringify(t.gateway.calls.at(-1)!.request.messages);
    expect(sent).not.toContain('first ');
    expect(sent).toContain('fourth ');
    const started = events(res.body)[0] as { omittedMessages: number };
    expect(started.omittedMessages).toBeGreaterThan(0);
    expect((await lastMessage(id)).omittedMessages).toBe(started.omittedMessages);
    t.gateway.models = roomy;
  });

  it('records an upstream failure after some output, with its code', async () => {
    const id = await newConversation();
    t.gateway.script = async function* () {
      yield { type: 'start', routeId: 'r' };
      yield { type: 'text_delta', text: 'Partly' };
      yield { type: 'error', error: new GatewayError('upstream_error', 'The model provider returned an error.') };
    };
    const stream = events((await send(id, 'q')).body);
    expect(stream.at(-1)).toMatchObject({ type: 'error', code: 'UPSTREAM_ERROR' });
    expect(await lastMessage(id)).toMatchObject({ status: 'PARTIAL', text: 'Partly', errorCode: 'UPSTREAM_ERROR' });
  });

  it.each([
    ['NO_ACTIVE_SUBSCRIPTION', undefined],
    ['ALLOWANCE_EXHAUSTED', '2027-01-01T00:00:00.000Z'],
  ] as const)('maps %s to a 402 and stores nothing', async (code, resetAt) => {
    const id = await newConversation();
    t.gateway.script = refuse(
      billingToGatewayError(new BillingError(code, 'refused', resetAt ? { resetAt } : {})),
    );
    const res = await send(id, 'hello');
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      error: { code: 'ALLOWANCE_EXHAUSTED', details: { billingCode: code, ...(resetAt ? { resetAt } : {}) } },
    });
    expect((await detail(id)).messages).toEqual([]);
    // Never a second attempt against the wallet.
    expect(t.gateway.calls.map((c) => c.options.funding)).toEqual(['subscription']);
  });

  it('passes retry information of a rate limit through', async () => {
    const id = await newConversation();
    t.gateway.script = refuse(new GatewayError('limit_exceeded', 'Rate limit reached', { retryAfterSeconds: 30 }));
    const res = await send(id, 'hello');
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
  });

  it('does not offer a model the member cannot use', async () => {
    const res = await alice.call('POST', `${BASE}/conversations`, { model: 'not-mine' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'MODEL_NOT_AVAILABLE' } });
  });

  it('never writes prompt or answer text to the log', async () => {
    const id = await newConversation();
    t.gateway.script = answerWith('ANSWER-MARKER-77');
    await send(id, 'PROMPT-MARKER-77');
    expect(t.logs()).not.toContain('PROMPT-MARKER-77');
    expect(t.logs()).not.toContain('ANSWER-MARKER-77');
  });
});

describe('regenerate', () => {
  it('replaces the last answer and keeps the question', async () => {
    const id = await newConversation();
    await send(id, 'q');
    const before = await lastMessage(id);
    t.gateway.script = answerWith('Second answer');
    const res = await alice.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    expect(events(res.body).at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
    const after = await detail(id);
    expect(after.messages).toHaveLength(2);
    expect(after.messages[1]).toMatchObject({ id: before.id, text: 'Second answer' });
    expect(t.gateway.calls[1]!.request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'q' }] }]);
  });

  it('keeps the old answer when the new attempt is refused', async () => {
    const id = await newConversation();
    await send(id, 'q');
    t.gateway.script = refuse(new GatewayError('allowance_exhausted', 'exhausted'));
    const res = await alice.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    expect(res.statusCode).toBe(402);
    expect(await lastMessage(id)).toMatchObject({ text: 'Hello world', status: 'COMPLETE' });
  });
});

describe('temporary chat', () => {
  it('writes no conversation, message or attachment rows', async () => {
    const count = () =>
      Promise.all([t.db.studioConversation.count(), t.db.studioMessage.count(), t.db.studioAttachment.count()]);
    const before = await count();
    const res = await alice.call('POST', `${BASE}/temporary/messages`, {
      model: 'muxai-demo-small',
      systemInstructions: 'sys',
      messages: [
        { role: 'user', text: 'a' },
        { role: 'assistant', text: 'b' },
        { role: 'user', text: 'c' },
      ],
    });
    expect(events(res.body).map((e) => e.type)).toEqual(['started', 'delta', 'delta', 'usage', 'finish']);
    expect(events(res.body)[0]).toMatchObject({ conversationId: null, messageId: null });
    expect(await count()).toEqual(before);
    expect(t.gateway.calls[0]!.request.messages).toHaveLength(4);
  });
});

describe('attachments', () => {
  it('rejects types outside the allow-list, mismatched content and oversized files', async () => {
    const id = await newConversation();
    const exe = await alice.upload(id, 'run.exe', Buffer.from('MZ'));
    expect(exe.statusCode).toBe(415);
    expect(exe.json()).toMatchObject({ error: { code: 'UNSUPPORTED_FILE_TYPE' } });
    const disguised = await alice.upload(id, 'picture.png', Buffer.from('<script>alert(1)</script>'));
    expect(disguised.json()).toMatchObject({ error: { code: 'FILE_CONTENT_MISMATCH' } });
    const binaryText = await alice.upload(id, 'notes.txt', Buffer.from([0x41, 0x00, 0x42]));
    expect(binaryText.statusCode).toBe(415);
    const big = await alice.upload(id, 'big.txt', Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
    expect(big.statusCode).toBe(413);
    const huge = await alice.upload(id, 'huge.txt', Buffer.alloc(21 * 1024 * 1024, 'a'));
    expect(huge.statusCode).toBe(413);
    expect((await detail(id)).pendingAttachments).toEqual([]);
  });

  it('extracts text from Markdown and PDF and sends it with the message', async () => {
    const id = await newConversation();
    const md = await alice.upload(id, 'notes.md', Buffer.from('# Title\nسلام دنیا'));
    const doc = await alice.upload(id, 'report.pdf', pdf('Revenue grew'));
    expect(md.json()).toMatchObject({ data: { status: 'EXTRACTED', mediaType: 'text/markdown' } });
    expect(doc.json()).toMatchObject({ data: { status: 'EXTRACTED', mediaType: 'application/pdf' } });
    const attachmentIds = [md, doc].map((r) => r.json<{ data: { id: string } }>().data.id);
    expect((await send(id, 'summarise', alice, { attachmentIds })).statusCode).toBe(200);

    const parts = t.gateway.calls[0]!.request.messages.at(-1)!.content;
    expect(parts).toMatchObject([
      { type: 'file', name: 'notes.md', text: '# Title\nسلام دنیا' },
      { type: 'file', name: 'report.pdf', text: 'Revenue grew' },
      { type: 'text', text: 'summarise' },
    ]);
    const conversation = await detail(id);
    expect(conversation.messages[0]!.attachments).toHaveLength(2);
    expect(conversation.pendingAttachments).toEqual([]);
  });

  it('marks a PDF without a text layer as needs_ocr and refuses to send it', async () => {
    const id = await newConversation();
    const scan = await alice.upload(id, 'scan.pdf', pdf(null));
    expect(scan.json()).toMatchObject({ data: { status: 'NEEDS_OCR' } });
    const attachmentId = scan.json<{ data: { id: string } }>().data.id;
    const res = await send(id, 'read it', alice, { attachmentIds: [attachmentId] });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: 'ATTACHMENT_NOT_USABLE' } });
    expect(t.gateway.calls).toHaveLength(0);
  });

  it('sends images only to vision models', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const id = await newConversation();
    const image = await alice.upload(id, 'chart.png', png);
    const attachmentIds = [image.json<{ data: { id: string } }>().data.id];
    const refused = await send(id, 'what is this', alice, { attachmentIds });
    expect(refused.json()).toMatchObject({ error: { code: 'MODEL_LACKS_VISION' } });
    expect((await send(id, 'what is this', alice, { attachmentIds, model: 'vision-model' })).statusCode).toBe(200);
    expect(t.gateway.calls[0]!.request.messages.at(-1)!.content).toContainEqual({
      type: 'image',
      base64: png.toString('base64'),
      mediaType: 'image/png',
    });
  });

  it('removes stored files with the conversation', async () => {
    const id = await newConversation();
    await alice.upload(id, 'a.txt', Buffer.from('to be deleted'));
    const row = await t.db.studioAttachment.findFirstOrThrow({ where: { conversationId: id } });
    const { existsSync } = await import('node:fs');
    const { join, resolve } = await import('node:path');
    const { findRepoRoot } = await import('@muxai/config');
    const file = join(resolve(findRepoRoot(), t.env.STORAGE_DIR), alice.workspaceId, 'documents', row.objectId);
    expect(existsSync(file)).toBe(true);
    await alice.call('DELETE', `${BASE}/conversations/${id}`);
    expect(existsSync(file)).toBe(false);
    expect(await t.db.studioAttachment.count({ where: { conversationId: id } })).toBe(0);
  });
});

describe('playground and context', () => {
  it('passes the settings through, estimates, and stores nothing', async () => {
    const before = await t.db.studioMessage.count();
    const body = {
      model: 'muxai-demo-small',
      system: 'sys',
      prompt: 'weather?',
      temperature: 0.2,
      maxOutputTokens: 100,
      responseFormat: { type: 'json_schema', schema: { type: 'object', properties: {} } },
      tools: [{ name: 'get_weather', parameters: { type: 'object' } }],
    };
    const estimate = await alice.call('POST', `${BASE}/playground/estimate`, body);
    expect(estimate.json()).toEqual({ data: { maxCost: '0.065536000' } });
    t.gateway.script = async function* () {
      yield { type: 'start', routeId: 'r' };
      yield { type: 'tool_call_delta', index: 0, id: 'call_1', name: 'get_weather', argumentsDelta: '{}' };
      yield { type: 'finish', reason: 'tool_calls' };
    };
    const run = events((await alice.call('POST', `${BASE}/playground/run`, body)).body);
    expect(run[1]).toMatchObject({ type: 'tool_call', name: 'get_weather', argumentsDelta: '{}' });
    expect(t.gateway.calls[0]!.request).toMatchObject({
      temperature: 0.2,
      maxOutputTokens: 100,
      tools: body.tools,
      responseFormat: body.responseFormat,
      stream: true,
    });
    expect(await t.db.studioMessage.count()).toBe(before);
  });

  it('validates the request', async () => {
    const res = await alice.call('POST', `${BASE}/playground/run`, { model: 'muxai-demo-small', prompt: 'x', temperature: 9 });
    expect(res.statusCode).toBe(400);
  });

  it('reports the allowance, or why there is none, and filters by plan', async () => {
    const context = async () =>
      (await alice.call('GET', `${BASE}/context`)).json<{ data: StudioContextDto }>().data;
    t.entitlements.allowance = null;
    expect(await context()).toMatchObject({ allowance: null, allowanceUnavailable: 'NO_ACTIVE_SUBSCRIPTION' });

    t.entitlements.allowance = {
      subscriptionId: 's',
      seatId: 'seat',
      planName: 'Team',
      limit: 10_000_000_000n,
      consumed: 2_500_000_000n,
      reserved: 0n,
      remaining: 7_500_000_000n,
      resetAt: '2027-01-01T00:00:00.000Z',
      expiresAt: '2027-06-01T00:00:00.000Z',
      allowedModels: ['muxai-demo-small'],
      rateLimits: [],
      tools: [],
    };
    const result = await context();
    expect(result.allowance).toMatchObject({ remaining: '7.500000000', resetAt: '2027-01-01T00:00:00.000Z' });
    expect(result.models.map((m) => m.id)).toEqual(['muxai-demo-small']);
    expect(result.models[0]!.prices!.output).toBe('8.000000000');
  });
});
