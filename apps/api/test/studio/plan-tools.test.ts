// The plan's `tools` decide which Studio features a seat may use. No fakes: real billing and gateway.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PLAN_TOOLS,
  type AssistantDto,
  type DocumentDto,
  type DownloadLinkDto,
  type MediaJobDto,
  type MediaModelDto,
  type PlanTool,
  type StudioContextDto,
} from '@muxai/contracts';
import { StudioIngestJob } from '../../src/domains/studio/jobs/ingest.job.ts';
import { StudioMediaJobRunner } from '../../src/domains/studio/jobs/media.job.ts';
import { startTestApp, type TestApp } from '../identity/helpers.ts';
import { member as signIn, type Member } from './fixtures.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

let t: TestApp;
let billing: Billing;

beforeAll(async () => {
  t = await startTestApp();
  billing = await setUpBilling(t.app);
});
afterAll(async () => {
  await t.app.close();
});

const member = (tools: PlanTool[] | null) => signIn(t, billing, { plan: tools === null ? null : { tools } });
const without = (tool: PlanTool) => member(PLAN_TOOLS.filter((other) => other !== tool));

const assistantBody = { name: 'Helper', model: 'muxai-demo-small' };
const image = { type: 'image', model: 'muxai-demo-image', prompt: 'a lighthouse', count: 1 };
const speech = { type: 'speech', model: 'muxai-demo-speech', text: 'hello' };
const video = { type: 'video', model: 'muxai-demo-video', prompt: 'waves', durationSeconds: 1 };
const transcribeUrl = '/media/transcriptions?model=muxai-demo-transcribe';

function wav(): Buffer {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + 16_000, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8_000, 24);
  head.writeUInt32LE(16_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(16_000, 40);
  return Buffer.concat([head, Buffer.alloc(16_000)]);
}

type Response = Awaited<ReturnType<Member['call']>>;

async function refused(tool: PlanTool, responses: Promise<Response>[]): Promise<void> {
  for (const response of await Promise.all(responses)) {
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'TOOL_NOT_IN_PLAN', details: { tool } } });
  }
}

/** A refusal comes before anything is stored, queued or reserved. */
async function nothingHappened(m: Member): Promise<void> {
  const where = { workspaceId: m.workspaceId };
  expect(
    await Promise.all([
      t.db.reservation.count({ where }),
      t.db.studioMediaJob.count({ where }),
      t.db.studioDocument.count({ where }),
      t.db.studioAssistant.count({ where }),
      t.db.studioConversation.count({ where }),
    ]),
  ).toEqual([0, 0, 0, 0, 0]);
}

const tools = async (m: Member) => (await m.data<StudioContextDto>('GET', '/context')).tools;

const runMedia = (m: Member, jobId: string) =>
  t.app.get(StudioMediaJobRunner, { strict: false }).run({ workspaceId: m.workspaceId, payload: { jobId } });
const runIngest = (m: Member, documentId: string) =>
  t.app.get(StudioIngestJob, { strict: false }).run({ workspaceId: m.workspaceId, payload: { documentId, userId: m.userId } });

async function generate(m: Member, input: object): Promise<MediaJobDto> {
  const { id } = await m.data<MediaJobDto>('POST', '/media/jobs', input);
  await runMedia(m, id);
  return (await m.data<MediaJobDto[]>('GET', '/media/jobs')).find((job) => job.id === id)!;
}

/** Moves the member's seat to a plan without any Studio feature. */
async function moveToBarePlan(m: Member): Promise<void> {
  const admin = principalOf(m.userId, m.workspaceId);
  await billing.unassign(admin, m.userId);
  await billing.subscribe(admin, m.userId, { tools: [] });
}

describe('assistants', () => {
  it('are refused without the plan feature and work with it', async () => {
    const outside = await without('assistants');
    expect(await tools(outside)).not.toContain('assistants');
    await refused('assistants', [outside.call('POST', '/assistants', assistantBody)]);
    expect(await outside.data('GET', '/assistants')).toEqual([]);
    await nothingHappened(outside);

    const inside = await member(['assistants']);
    const assistant = await inside.data<AssistantDto>('POST', '/assistants', assistantBody);
    const chat = await inside.data<{ id: string }>('POST', '/conversations', { model: assistant.model, assistantId: assistant.id });
    expect((await inside.call('POST', `/conversations/${chat.id}/messages`, { text: 'hi' })).statusCode).toBe(200);
    // Chat itself belongs to every plan.
    expect((await outside.call('POST', '/temporary/messages', { model: 'muxai-demo-small', messages: [{ role: 'user', text: 'hi' }] })).statusCode).toBe(200);
    // Searching documents needs the knowledge base too.
    await refused('knowledge', [inside.call('POST', '/assistants', { ...assistantBody, tools: ['knowledge_search'] })]);
  });
});

describe('knowledge base', () => {
  it('is refused without the plan feature and works with it', async () => {
    const outside = await without('knowledge');
    await refused('knowledge', [
      outside.upload('/documents', 'a.txt', 'text'),
      outside.call('POST', '/assistants', { ...assistantBody, tools: ['knowledge_search'] }),
    ]);
    await nothingHappened(outside);
    expect(await outside.data('GET', '/documents')).toEqual([]);

    const inside = await member(['knowledge']);
    const uploaded = await inside.upload('/documents', 'a.txt', 'The code is 7.');
    expect(uploaded.statusCode, uploaded.body).toBeLessThan(300);
    await runIngest(inside, uploaded.json<{ data: DocumentDto }>().data.id);
    expect((await inside.data<DocumentDto[]>('GET', '/documents'))[0]!.status).toBe('READY');
  });
});

describe('image', () => {
  it('is refused without the plan feature and works with it', async () => {
    const outside = await without('image');
    expect((await outside.data<MediaModelDto[]>('GET', '/media/models')).flatMap((m) => m.operations)).not.toContain('image');
    await refused('image', [
      outside.call('POST', '/media/estimate', image),
      outside.call('POST', '/media/jobs', image),
      outside.upload('/media/image-edits', 'a.png', 'x', { model: image.model, prompt: 'x' }),
    ]);
    await nothingHappened(outside);
    expect(await generate(await member(['image']), image)).toMatchObject({ status: 'COMPLETE' });
  });
});

describe('audio', () => {
  it('is refused in both directions without the plan feature and works with it', async () => {
    const outside = await without('audio');
    await refused('audio', [
      outside.call('POST', '/media/estimate', speech),
      outside.call('POST', '/media/jobs', speech),
      outside.upload(transcribeUrl, 'a.wav', wav()),
    ]);
    await nothingHappened(outside);

    const inside = await member(['audio']);
    expect(await generate(inside, speech)).toMatchObject({ status: 'COMPLETE' });
    expect((await inside.upload(transcribeUrl, 'a.wav', wav())).statusCode).toBeLessThan(300);
  });
});

describe('video', () => {
  it('is refused without the plan feature and works with it', async () => {
    const outside = await without('video');
    await refused('video', [outside.call('POST', '/media/estimate', video), outside.call('POST', '/media/jobs', video)]);
    await nothingHappened(outside);
    expect(await generate(await member(['video']), video)).toMatchObject({ status: 'COMPLETE' });
  });
});

describe('without a seat, and after a feature is lost', () => {
  it('says there is no seat, not that the plan lacks the feature; listing needs neither', async () => {
    const outsider = await member(null);
    for (const list of ['/documents', '/assistants', '/media/jobs', '/conversations']) {
      expect(await outsider.data('GET', list), list).toEqual([]);
    }
    // Something that is not the caller's is unknown first, whatever their plan.
    for (const response of [
      await outsider.call('POST', '/documents/nope/retry'),
      await outsider.call('PUT', '/assistants/nope', assistantBody),
      await outsider.call('POST', '/assistants', { ...assistantBody, tools: ['knowledge_search'], documentIds: ['nope'] }),
    ]) {
      expect(response.statusCode, response.body).toBe(404);
    }
    for (const response of [
      await outsider.upload('/documents', 'a.txt', 'text'),
      await outsider.call('POST', '/assistants', assistantBody),
      await outsider.call('POST', '/media/jobs', image),
    ]) {
      expect(response.statusCode).toBe(402);
      expect(response.json()).toMatchObject({ error: { code: 'NO_ACTIVE_SUBSCRIPTION' } });
    }
    await nothingHappened(outsider);
  });

  it('keeps listing, reading, sharing, downloading and deleting own things, and runs nothing new', async () => {
    const m = await member([...PLAN_TOOLS]);
    const done = await generate(m, image);
    const document = (await m.upload('/documents', 'a.txt', 'The code is 7.')).json<{ data: DocumentDto }>().data;
    await runIngest(m, document.id);
    const assistant = await m.data<AssistantDto>('POST', '/assistants', assistantBody);
    const chat = await m.data<{ id: string }>('POST', '/conversations', { model: assistant.model, assistantId: assistant.id });
    expect((await m.call('POST', `/conversations/${chat.id}/messages`, { text: 'hi' })).statusCode).toBe(200);
    const queued = await m.data<MediaJobDto>('POST', '/media/jobs', image);
    const pending = (await m.upload('/documents', 'b.txt', 'Another.')).json<{ data: DocumentDto }>().data;
    await moveToBarePlan(m);
    expect(await tools(m)).toEqual([]);

    await refused('assistants', [
      m.call('POST', `/conversations/${chat.id}/messages`, { text: 'again' }),
      m.call('POST', `/conversations/${chat.id}/regenerate`, {}),
      m.call('PUT', `/assistants/${assistant.id}`, assistantBody),
    ]);
    await refused('knowledge', [m.call('POST', `/documents/${pending.id}/retry`)]);

    // Work queued earlier is checked again when it runs, before anything is reserved.
    const before = await t.db.reservation.count({ where: { workspaceId: m.workspaceId } });
    await runMedia(m, queued.id);
    await runIngest(m, pending.id);
    expect(await t.db.reservation.count({ where: { workspaceId: m.workspaceId } })).toBe(before);
    expect(await t.db.studioMediaJob.findFirstOrThrow({ where: { id: queued.id } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'TOOL_NOT_IN_PLAN',
    });
    expect(await t.db.studioDocument.findFirstOrThrow({ where: { id: pending.id } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'TOOL_NOT_IN_PLAN',
    });

    expect((await m.data<DocumentDto[]>('GET', '/documents')).map((d) => d.id)).toContain(document.id);
    expect((await m.data<AssistantDto[]>('GET', '/assistants')).map((a) => a.id)).toEqual([assistant.id]);
    expect((await m.data<MediaJobDto[]>('GET', '/media/jobs?operation=image')).map((j) => j.id)).toContain(done.id);
    expect((await m.call('PATCH', `/documents/${document.id}`, { visibility: 'WORKSPACE' })).statusCode).toBe(200);
    expect((await m.call('GET', `/conversations/${chat.id}`)).statusCode).toBe(200);
    expect((await m.data<DownloadLinkDto>('GET', `/media/jobs/${done.id}/files/0`)).url).toBeTruthy();
    expect((await m.data<DownloadLinkDto>('GET', `/documents/${document.id}/download`)).url).toBeTruthy();
    for (const url of [`/media/jobs/${done.id}`, `/documents/${document.id}`, `/assistants/${assistant.id}`, `/conversations/${chat.id}`]) {
      expect((await m.call('DELETE', url)).statusCode, url).toBe(200);
    }
  });
});
