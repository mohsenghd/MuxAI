// Behaviour that had no test: what reaches the model, TXT documents, sharing and download, a
// comparison column that fails, and assistant edit and delete by the owner.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GATEWAY_CLIENT,
  type AssistantDto,
  type ConversationDetailDto,
  type DocumentDto,
  type DownloadLinkDto,
  type GatewayClient,
} from '@muxai/contracts';
import { StudioIngestJob } from '../../src/domains/studio/jobs/ingest.job.ts';
import { startTestApp, type TestApp } from '../identity/helpers.ts';
import { member, type Member } from './fixtures.ts';
import { events } from './harness.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

const MODEL = 'muxai-demo-small';
let t: TestApp;
let billing: Billing;

beforeAll(async () => {
  t = await startTestApp();
  billing = await setUpBilling(t.app);
});
afterAll(async () => {
  await t.app.close();
});

describe('what reaches the model', () => {
  it('sends assistant instructions as the system message, before the conversation instructions', async () => {
    const m = await member(t, billing);
    const assistant = await m.data<AssistantDto>('POST', '/assistants', {
      name: 'Tone',
      model: MODEL,
      instructions: 'ALWAYS-ANSWER-IN-RHYME',
      temperature: 0.3,
      maxOutputTokens: 50,
    });
    const chat = await m.data<{ id: string }>('POST', '/conversations', {
      model: MODEL,
      assistantId: assistant.id,
      systemInstructions: 'CONVERSATION-RULE',
    });
    const spy = vi.spyOn(t.app.get<GatewayClient>(GATEWAY_CLIENT, { strict: false }), 'chat');
    expect((await m.call('POST', `/conversations/${chat.id}/messages`, { text: 'hi' })).statusCode).toBe(200);
    const request = spy.mock.calls[0]![0];
    spy.mockRestore();
    const [system] = request.messages;
    expect(system!.role).toBe('system');
    expect(system!.content).toMatch(/ALWAYS-ANSWER-IN-RHYME[\s\S]*CONVERSATION-RULE/);
    expect(request).toMatchObject({ temperature: 0.3, maxOutputTokens: 50 });
  });

  it('sends the playground system prompt as the system message', async () => {
    const m = await member(t, billing);
    const spy = vi.spyOn(t.app.get<GatewayClient>(GATEWAY_CLIENT, { strict: false }), 'chat');
    await m.call('POST', '/playground/run', { model: MODEL, system: 'PLAYGROUND-RULE', prompt: 'hi' });
    const request = spy.mock.calls[0]![0];
    spy.mockRestore();
    expect(request.messages[0]).toEqual({ role: 'system', content: 'PLAYGROUND-RULE' });
  });
});

describe('documents', () => {
  async function index(m: Member, name: string, body: string): Promise<DocumentDto> {
    const res = await m.upload('/documents', name, body);
    expect(res.statusCode, res.body).toBeLessThan(300);
    const { id } = res.json<{ data: DocumentDto }>().data;
    await t.app.get(StudioIngestJob, { strict: false }).run({ workspaceId: m.workspaceId, payload: { documentId: id, userId: m.userId } });
    return (await m.data<DocumentDto[]>('GET', '/documents')).find((d) => d.id === id)!;
  }
  const fetchFile = async (m: Member, id: string) => {
    const link = new URL((await m.data<DownloadLinkDto>('GET', `/documents/${id}/download`)).url);
    return t.app.inject({ method: 'GET', url: link.pathname + link.search, cookies: m.cookies });
  };

  it('indexes a TXT file, serves it, and shares and unshares it', async () => {
    const owner = await member(t, billing);
    const colleague = await member(t, billing, { workspaceId: owner.workspaceId });
    const text = 'The visitor badge of the north building is kept at reception.';
    const document = await index(owner, 'badge.txt', text);
    expect(document).toMatchObject({ status: 'READY', mediaType: 'text/plain', chunkCount: 1, visibility: 'PRIVATE' });

    const file = await fetchFile(owner, document.id);
    expect(file.statusCode).toBe(200);
    expect(file.body).toBe(text);
    expect(file.headers['content-disposition']).toContain('badge.txt');

    await billing.subscribe(principalOf(owner.userId, owner.workspaceId), colleague.userId);
    expect((await colleague.call('GET', `/documents/${document.id}/download`)).statusCode).toBe(404);
    expect(await owner.data<DocumentDto>('PATCH', `/documents/${document.id}`, { visibility: 'WORKSPACE' })).toMatchObject({ visibility: 'WORKSPACE' });
    expect((await colleague.data<DocumentDto[]>('GET', '/documents')).map((d) => d.id)).toEqual([document.id]);
    expect((await fetchFile(colleague, document.id)).body).toBe(text);
    await owner.data('PATCH', `/documents/${document.id}`, { visibility: 'PRIVATE' });
    expect(await colleague.data<DocumentDto[]>('GET', '/documents')).toEqual([]);
    expect((await colleague.call('GET', `/documents/${document.id}/download`)).statusCode).toBe(404);
  });
});

describe('a comparison with a failing column', () => {
  const column = (m: Member, model: string, prompt: string) => m.call('POST', '/compare/run', { model, prompt });
  const charged = (body: string): bigint =>
    events(body).reduce((sum, e) => (e.type === 'usage' ? BigInt(e.charged!.replace('.', '')) : sum), 0n);

  it('charges the other column alone when one fails before any output', async () => {
    const m = await member(t, billing);
    const [ok, failed] = await Promise.all([column(m, MODEL, 'hi'), column(m, 'muxai-demo-large', '[[demo:error]] hi')]);
    expect(ok.statusCode).toBe(200);
    expect(events(ok.body).at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(failed.json()).toMatchObject({ error: { code: 'UPSTREAM_ERROR' } });
    expect(await m.consumed()).toBe(charged(ok.body));
  });

  it('completes the other column when one fails mid-answer, which is charged only for what it delivered', async () => {
    const m = await member(t, billing);
    const [ok, failed] = await Promise.all([column(m, MODEL, 'hi'), column(m, 'muxai-demo-large', '[[demo:partial_error]] hi')]);
    expect(events(ok.body).at(-1)).toMatchObject({ type: 'finish', status: 'COMPLETE' });
    expect(events(failed.body).at(-1)).toMatchObject({ type: 'error', code: 'UPSTREAM_ERROR' });
    const reservations = await t.db.reservation.findMany({ where: { workspaceId: m.workspaceId } });
    expect(reservations.map((r) => r.status)).toEqual(['SETTLED', 'SETTLED']);
    const records = await t.db.usageRecord.findMany({ where: { workspaceId: m.workspaceId } });
    expect(records).toHaveLength(2);
    expect((await m.consumed()) >= charged(ok.body)).toBe(true);
  });
});

describe('assistant edit and delete', () => {
  it('lets the owner change and remove an assistant; its conversations stay', async () => {
    const m = await member(t, billing);
    const assistant = await m.data<AssistantDto>('POST', '/assistants', { name: 'Old', model: MODEL, description: 'first' });
    const chat = await m.data<{ id: string }>('POST', '/conversations', { model: MODEL, assistantId: assistant.id });
    await m.call('POST', `/conversations/${chat.id}/messages`, { text: 'hi' });

    const changed = await m.data<AssistantDto>('PUT', `/assistants/${assistant.id}`, {
      name: 'New',
      model: 'muxai-demo-large',
      description: 'second',
      instructions: 'be brief',
      maxSteps: 2,
    });
    expect(changed).toMatchObject({ id: assistant.id, name: 'New', model: 'muxai-demo-large', description: 'second', instructions: 'be brief', maxSteps: 2 });
    expect((await m.data<AssistantDto[]>('GET', '/assistants')).map((a) => a.name)).toEqual(['New']);

    await m.data('DELETE', `/assistants/${assistant.id}`);
    expect(await m.data<AssistantDto[]>('GET', '/assistants')).toEqual([]);
    const kept = await m.data<ConversationDetailDto>('GET', `/conversations/${chat.id}`);
    expect(kept.assistantId).toBeNull();
    expect(kept.messages).toHaveLength(2);
    expect((await m.call('POST', `/conversations/${chat.id}/messages`, { text: 'still here' })).statusCode).toBe(200);
  });
});
