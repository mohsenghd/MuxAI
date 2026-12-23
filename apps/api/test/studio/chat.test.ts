// The core chat path with NO fakes: real gateway with the local demo provider, real billing and
// subscriptions on PostgreSQL. The gateway is only observed, never replaced.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  CSRF_HEADER,
  GATEWAY_CLIENT,
  SESSION_COOKIE,
  type ChatMessageDto,
  type ConversationDetailDto,
  type ConversationDto,
  type GatewayClient,
  type StudioContextDto,
} from '@muxai/contracts';
import type { PlanInput } from '@muxai/contracts';
import { SubscriptionsService } from '../../src/domains/billing/subscriptions/subscriptions.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { createUser, createWorkspaceWith, login, startTestApp, type TestApp } from '../identity/helpers.ts';
import { events, pdf, waitFor } from './harness.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

const PORT = 4133;
const BASE = '/api/studio';

let t: TestApp;
let billing: Billing;
let gateway: GatewayClient;
let chat: MockInstance<GatewayClient['chat']>;
let estimates: MockInstance<GatewayClient['estimate']>;
let alice: User;
let sameWorkspace: User;
let otherWorkspace: User;

beforeAll(async () => {
  t = await startTestApp();
  await t.app.listen({ port: PORT, host: '127.0.0.1' });
  billing = await setUpBilling(t.app);
  gateway = t.app.get(GATEWAY_CLIENT, { strict: false });
  chat = vi.spyOn(gateway, 'chat');
  estimates = vi.spyOn(gateway, 'estimate');
  alice = await signIn();
  sameWorkspace = await signIn({ workspaceId: alice.workspaceId });
  otherWorkspace = await signIn();
});
afterAll(async () => {
  expect(await t.app.get(ReconciliationService, { strict: false }).findDifferences()).toEqual([]);
  await t.app.close();
});
// Every test here ends with a known outcome, so no amount stays reserved.
afterEach(async () => {
  expect((await allowance(alice)).reserved).toBe(0n);
  chat.mockClear();
  estimates.mockClear();
});

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface User {
  userId: string;
  workspaceId: string;
  cookie: string;
  csrf: string;
  subscriptionId: () => Promise<string>;
  call(method: Method, url: string, payload?: object): ReturnType<TestApp['app']['inject']>;
  upload(conversationId: string, name: string, body: Buffer): ReturnType<TestApp['app']['inject']>;
}

/** A signed-in member. Without `workspaceId` they get a workspace, and a seat unless `plan` is null. */
async function signIn({ workspaceId, plan = {} }: { workspaceId?: string; plan?: Partial<PlanInput> | null } = {}): Promise<User> {
  const actor = await createUser(t);
  let workspace = workspaceId;
  if (workspace) await t.identity.ensureMembership({ workspaceId: workspace, userId: actor.userId, role: 'MEMBER' });
  else {
    workspace = await createWorkspaceWith(t, actor, 'ADMIN');
    if (plan) await billing.subscribe(principalOf(actor.userId, workspace), actor.userId, plan);
  }
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  return {
    userId: actor.userId,
    workspaceId: workspace,
    cookie: `${SESSION_COOKIE}=${session.token}`,
    csrf: session.me.csrfToken,
    subscriptionId: async () => (await t.db.subscription.findFirstOrThrow({ where: { workspaceId: workspace } })).id,
    call: (method, url, payload) => t.app.inject({ method, url, headers, cookies, ...(payload ? { payload } : {}) }),
    upload: (conversationId, name, body) => {
      const boundary = 'studio-test-boundary';
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`,
        ),
        body,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return t.app.inject({
        method: 'POST',
        url: `${BASE}/conversations/${conversationId}/attachments`,
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        cookies,
        payload,
      });
    },
  };
}

const context = async (user: User): Promise<StudioContextDto> =>
  (await user.call('GET', `${BASE}/context`)).json<{ data: StudioContextDto }>().data;
const nano = (value: string): bigint => BigInt(value.replace('.', ''));
async function allowance(user: User): Promise<{ consumed: bigint; reserved: bigint }> {
  const { allowance: a } = await context(user);
  return { consumed: nano(a!.consumed), reserved: nano(a!.reserved) };
}
const usageCount = (user: User) => t.db.usageRecord.count({ where: { workspaceId: user.workspaceId } });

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

/** Sends over a real socket, waits for the first words, then hangs up like the Stop button. */
async function sendAndStop(id: string, text: string, whileStreaming?: () => Promise<void>): Promise<void> {
  const stop = new AbortController();
  const res = await fetch(`http://127.0.0.1:${PORT}${BASE}/conversations/${id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: alice.cookie, origin: t.env.WEB_ORIGIN, 'x-muxai-csrf': alice.csrf },
    body: JSON.stringify({ text }),
    signal: stop.signal,
  });
  const reader = res.body!.getReader();
  let seen = '';
  while (!seen.includes('event: delta')) seen += new TextDecoder().decode((await reader.read()).value);
  await whileStreaming?.();
  stop.abort();
  await waitFor(async () => (await lastMessage(id)).status !== 'STREAMING');
}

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
    chat.mockClear();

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
    expect(chat).not.toHaveBeenCalled();
    expect((await detail(id)).messages).toHaveLength(2);
  });
});

describe('sending', () => {
  it('streams the answer, stores usage and the charge, and moves the allowance by exactly that', async () => {
    const id = await newConversation();
    const before = await allowance(alice);
    const res = await send(id, 'What is MuxAI?');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const stream = events(res.body);
    const types = stream.map((e) => e.type);
    expect(types[0]).toBe('started');
    expect(types.slice(-2)).toEqual(['usage', 'finish']);
    expect(types.slice(1, -2).every((type) => type === 'delta')).toBe(true);
    const usage = stream.at(-2) as { charged: string; usage: { inputTokens: number; outputTokens: number } };
    expect(usage.usage.inputTokens).toBeGreaterThan(0);
    expect(usage.usage.outputTokens).toBeGreaterThan(0);
    expect(nano(usage.charged)).toBeGreaterThan(0n);
    expect(res.body).not.toContain('route_');
    expect(await allowance(alice)).toEqual({ consumed: before.consumed + nano(usage.charged), reserved: 0n });

    const conversation = await detail(id);
    expect(conversation.title).toBe('What is MuxAI?');
    const answer = stream.flatMap((e) => (e.type === 'delta' ? [e.text] : [])).join('');
    expect(answer).toContain('demo response');
    expect(conversation.messages).toMatchObject([
      { role: 'user', text: 'What is MuxAI?', status: 'COMPLETE' },
      { role: 'assistant', text: answer, status: 'COMPLETE', charged: usage.charged, demo: true },
    ]);
    const row = await t.db.studioMessage.findFirstOrThrow({ where: { conversationId: id, role: 'ASSISTANT' } });
    expect(row.chargedNanoUsd).toBe(nano(usage.charged));
    expect(row.requestId).toBeNull();
  });

  it('always spends subscription allowance, with a fresh request id per attempt', async () => {
    const id = await newConversation();
    await send(id, 'one');
    await alice.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    await alice.call('POST', `${BASE}/temporary/messages`, { model: 'muxai-demo-small', messages: [{ role: 'user', text: 'x' }] });
    await alice.call('POST', `${BASE}/playground/run`, { model: 'muxai-demo-small', prompt: 'x' });
    await alice.call('POST', `${BASE}/playground/estimate`, { model: 'muxai-demo-small', prompt: 'x' });

    const options = chat.mock.calls.map((c) => c[2]);
    expect(options.map((o) => o.funding)).toEqual(Array(4).fill('subscription'));
    expect(estimates.mock.calls.map((c) => c[2])).toEqual(['subscription']);
    expect(new Set(options.map((o) => o.requestId)).size).toBe(4);
    expect(options.map((o) => o.surface)).toEqual([
      'studio_chat',
      'studio_chat',
      'studio_chat',
      'studio_playground',
    ]);
    expect(chat.mock.calls[0]![1]).toMatchObject({ kind: 'session', workspaceId: alice.workspaceId });
  });

  it('sends system instructions and the earlier turns to the model', async () => {
    const id = await newConversation();
    await alice.call('PATCH', `${BASE}/conversations/${id}`, { systemInstructions: 'Be terse' });
    await send(id, 'first');
    const first = (await lastMessage(id)).text;
    await send(id, 'second');
    expect(chat.mock.calls[1]![0].messages).toEqual([
      { role: 'system', content: 'Be terse' },
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: first },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ]);
  });

  it('keeps a partial answer when the client stops, and charges it once', async () => {
    const id = await newConversation();
    const before = { allowance: await allowance(alice), usage: await usageCount(alice) };
    await sendAndStop(id, '[[demo:stall]] long one', async () => {
      // While it streams, a second turn in the same conversation is refused.
      const busy = await send(id, 'again');
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toMatchObject({ error: { code: 'CONVERSATION_BUSY' } });
    });
    expect(chat.mock.calls[0]![2].signal?.aborted).toBe(true);
    const answer = await lastMessage(id);
    expect(answer).toMatchObject({ status: 'PARTIAL', errorCode: null });
    expect(answer.text.length).toBeGreaterThan(0);
    expect((await detail(id)).messages).toHaveLength(2);
    // The charge is reported after the stop, stored on the message and taken exactly once.
    expect(nano(answer.charged!)).toBeGreaterThan(0n);
    expect(await usageCount(alice)).toBe(before.usage + 1);
    expect(await allowance(alice)).toEqual({ consumed: before.allowance.consumed + nano(answer.charged!), reserved: 0n });
  });

  it('leaves out the oldest turns when the model window is too small, and says so', async () => {
    const id = await newConversation();
    const long = (mark: string) => `${mark} ${'word '.repeat(8_000)}`;
    await send(id, long('first'));
    await send(id, long('second'));
    await send(id, long('third'));
    const res = await send(id, long('fourth'));
    const sent = JSON.stringify(chat.mock.calls.at(-1)![0].messages);
    expect(sent).not.toContain('first ');
    expect(sent).toContain('fourth ');
    const started = events(res.body)[0] as { omittedMessages: number };
    expect(started.omittedMessages).toBeGreaterThan(0);
    expect((await lastMessage(id)).omittedMessages).toBe(started.omittedMessages);
  });

  it('records an upstream failure after some output, with its code', async () => {
    const id = await newConversation();
    const stream = events((await send(id, '[[demo:partial_error]] q')).body);
    expect(stream.at(-1)).toMatchObject({ type: 'error', code: 'UPSTREAM_ERROR' });
    const answer = await lastMessage(id);
    expect(answer).toMatchObject({ status: 'PARTIAL', errorCode: 'UPSTREAM_ERROR' });
    expect(answer.text.length).toBeGreaterThan(0);
  });

  it.each([
    ['NO_ACTIVE_SUBSCRIPTION', null, false],
    ['ALLOWANCE_EXHAUSTED', { allowancePerSeat: '0.000000001' }, true],
  ] as const)('maps %s to a 402 and stores nothing', async (code, plan, resets) => {
    const user = await signIn({ plan });
    const id = await newConversation(user);
    const res = await send(id, 'hello', user);
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      error: { code: 'ALLOWANCE_EXHAUSTED', details: { billingCode: code, ...(resets ? { resetAt: expect.any(String) } : {}) } },
    });
    expect((await detail(id, user)).messages).toEqual([]);
    // Never a second attempt against the wallet.
    expect(chat.mock.calls.map((c) => c[2].funding)).toEqual(['subscription']);
    expect(await usageCount(user)).toBe(0);
  });

  it('passes retry information of a rate limit through', async () => {
    const user = await signIn({ plan: { rateLimits: [{ window: '1h', maxRequests: 1, maxTokens: null }] } });
    const id = await newConversation(user);
    expect((await send(id, 'hello', user)).statusCode).toBe(200);
    const res = await send(id, 'hello again', user);
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not offer a model the member cannot use', async () => {
    const res = await alice.call('POST', `${BASE}/conversations`, { model: 'not-mine' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'MODEL_NOT_AVAILABLE' } });
  });

  it('never writes prompt or answer text to the log', async () => {
    const id = await newConversation();
    await send(id, 'PROMPT-MARKER-77');
    // The demo answer quotes the prompt, so this covers both directions.
    expect((await lastMessage(id)).text).toContain('PROMPT-MARKER-77');
    expect(t.logs()).not.toContain('PROMPT-MARKER-77');
    expect(t.logs()).not.toContain('demo response');
  });
});

describe('regenerate', () => {
  it('replaces the last answer and keeps the question', async () => {
    const id = await newConversation();
    await send(id, 'q');
    const before = await lastMessage(id);
    // The demo provider answers the same input the same way, so mark the old answer to see it go.
    await t.db.studioMessage.update({ where: { id: before.id }, data: { content: [{ type: 'text', text: 'stale' }] } });
    const spent = await allowance(alice);
    const res = await alice.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    expect(events(res.body).at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
    const after = await detail(id);
    expect(after.messages).toHaveLength(2);
    expect(after.messages[1]).toMatchObject({ id: before.id, text: before.text });
    expect(chat.mock.calls[1]![0].messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'q' }] }]);
    expect((await allowance(alice)).consumed).toBe(spent.consumed + nano(after.messages[1]!.charged!));
  });

  it('keeps the old answer when the new attempt is refused', async () => {
    const user = await signIn();
    const id = await newConversation(user);
    await send(id, 'q', user);
    const old = (await detail(id, user)).messages[1]!;
    const seat = await t.db.subscriptionSeat.findFirstOrThrow({ where: { userId: user.userId } });
    const admin = principalOf(user.userId, user.workspaceId);
    await t.app.get(SubscriptionsService, { strict: false }).unassignSeat(admin, seat.subscriptionId, seat.id);
    const res = await user.call('POST', `${BASE}/conversations/${id}/regenerate`, {});
    expect(res.statusCode).toBe(402);
    expect((await detail(id, user)).messages[1]).toMatchObject({ text: old.text, status: 'COMPLETE' });
  });
});

describe('temporary chat', () => {
  it('writes no conversation, message or attachment rows', async () => {
    const count = () =>
      Promise.all([t.db.studioConversation.count(), t.db.studioMessage.count(), t.db.studioAttachment.count()]);
    const before = await count();
    const spent = await allowance(alice);
    const res = await alice.call('POST', `${BASE}/temporary/messages`, {
      model: 'muxai-demo-small',
      systemInstructions: 'sys',
      messages: [
        { role: 'user', text: 'a' },
        { role: 'assistant', text: 'b' },
        { role: 'user', text: 'c' },
      ],
    });
    const stream = events(res.body);
    expect(stream[0]!.type).toBe('started');
    expect(stream.slice(-2).map((e) => e.type)).toEqual(['usage', 'finish']);
    expect(stream[0]).toMatchObject({ conversationId: null, messageId: null });
    expect(await count()).toEqual(before);
    expect(chat.mock.calls[0]![0].messages).toHaveLength(4);
    const charged = (stream.at(-2) as { charged: string }).charged;
    expect((await allowance(alice)).consumed).toBe(spent.consumed + nano(charged));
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

    const parts = chat.mock.calls[0]![0].messages.at(-1)!.content;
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
    expect(chat).not.toHaveBeenCalled();
  });

  it('sends images only to vision models', async () => {
    // No demo model reads pictures, so one is switched on for this test, as an operator would.
    const large = await t.db.aiModel.findUniqueOrThrow({ where: { id: 'muxai-demo-large' } });
    await t.db.aiModel.update({
      where: { id: large.id },
      data: { capabilities: { ...(large.capabilities as Record<string, boolean>), vision: true } },
    });
    try {
      // A real 1x1 picture.
      const png = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      const id = await newConversation();
      const image = await alice.upload(id, 'chart.png', png);
      const attachmentIds = [image.json<{ data: { id: string } }>().data.id];
      const refused = await send(id, 'what is this', alice, { attachmentIds });
      expect(refused.json()).toMatchObject({ error: { code: 'MODEL_LACKS_VISION' } });
      const accepted = await send(id, 'what is this', alice, { attachmentIds, model: large.id });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(chat.mock.calls[0]![0].messages.at(-1)!.content).toContainEqual({
        type: 'image',
        base64: png.toString('base64'),
        mediaType: 'image/png',
      });
    } finally {
      await t.db.aiModel.update({ where: { id: large.id }, data: { capabilities: large.capabilities! } });
    }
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
    const { maxCost } = estimate.json<{ data: { maxCost: string } }>().data;
    expect(nano(maxCost)).toBeGreaterThan(0n);
    const spent = await allowance(alice);
    const run = events((await alice.call('POST', `${BASE}/playground/run`, body)).body);
    const calls = run.flatMap((e) => (e.type === 'tool_call' ? [e] : []));
    expect(calls.map((c) => c.name ?? '').join('')).toBe('get_weather');
    expect(calls.map((c) => c.argumentsDelta ?? '').join('')).toBe('{}');
    const cost = (await allowance(alice)).consumed - spent.consumed;
    expect(cost).toBeGreaterThan(0n);
    expect(cost).toBeLessThanOrEqual(nano(maxCost));
    expect(chat.mock.calls[0]![0]).toMatchObject({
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
    const outsider = await signIn({ plan: null });
    expect(await context(outsider)).toMatchObject({ allowance: null, allowanceUnavailable: 'NO_ACTIVE_SUBSCRIPTION' });

    const user = await signIn({ plan: { allowancePerSeat: '7.500000000', allowedModels: ['muxai-demo-small'] } });
    const result = await context(user);
    expect(result.allowance).toMatchObject({ remaining: '7.500000000' });
    expect(result.allowance!.resetAt).toEqual(expect.any(String));
    expect(result.models.map((m) => m.id)).toEqual(['muxai-demo-small']);
    expect(result.models[0]!.prices!.output).toBe('0.800000000');
  });
});
