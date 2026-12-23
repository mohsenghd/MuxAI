// Knowledge base and assistants with NO fakes: real gateway, demo provider and demo embeddings,
// real billing. The ingestion job is run directly (it only executes in the worker process).
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, type Env } from '@muxai/config';
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  type AssistantDto,
  type ConversationDetailDto,
  type DocumentDto,
  type StudioContextDto,
} from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { StudioIngestJob } from '../../src/domains/studio/jobs/ingest.job.ts';
import { StudioPurgeService } from '../../src/domains/studio/purge.service.ts';
import { createUser, createWorkspaceWith, login, type TestApp } from '../identity/helpers.ts';
import { events } from './harness.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

let t: TestApp;
let billing: Billing;

beforeAll(async () => {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'error' };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) throw new Error('needs a muxai_test_<name> database');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  t = {
    app,
    env,
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
    logs: () => '',
    clock: undefined as never,
    routes: [],
  };
  billing = await setUpBilling(app);
});
afterAll(async () => {
  await t.app.close();
});

async function member(workspaceId?: string) {
  const actor = await createUser(t);
  let workspace = workspaceId;
  if (workspace) await t.identity.ensureMembership({ workspaceId: workspace, userId: actor.userId, role: 'MEMBER' });
  else workspace = await createWorkspaceWith(t, actor);
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    t.app.inject({ method, url: `/api/studio${url}`, cookies, headers, ...(payload ? { payload } : {}) });
  const data = async <T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object): Promise<T> => {
    const res = await call(method, url, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json<{ data: T }>().data;
  };
  const upload = (name: string, body: string | Buffer, visibility = 'PRIVATE') => {
    const boundary = 'studio-test-boundary';
    const head = `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`;
    return t.app.inject({
      method: 'POST',
      url: `/api/studio/documents?visibility=${visibility}`,
      cookies,
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([Buffer.from(head), Buffer.from(body), Buffer.from(`\r\n--${boundary}--\r\n`)]),
    });
  };
  /** Upload and run the job the worker would run. */
  const index = async (name: string, body: string | Buffer, visibility = 'PRIVATE'): Promise<DocumentDto> => {
    const res = await upload(name, body, visibility);
    expect(res.statusCode, res.body).toBeLessThan(300);
    const { id } = res.json<{ data: DocumentDto }>().data;
    await t.app
      .get(StudioIngestJob, { strict: false })
      .run({ workspaceId: workspace, payload: { documentId: id, userId: actor.userId } });
    return (await data<DocumentDto[]>('GET', '/documents')).find((d) => d.id === id)!;
  };
  const assistant = (over: object = {}) =>
    data<AssistantDto>('POST', '/assistants', {
      name: 'Helper',
      model: 'muxai-demo-small',
      tools: ['knowledge_search'],
      ...over,
    });
  const ask = async (assistantId: string, text: string) => {
    const { id } = await data<{ id: string }>('POST', '/conversations', { model: 'muxai-demo-small', assistantId });
    const res = await call('POST', `/conversations/${id}/messages`, { text });
    const answer = res.statusCode === 200 ? (await data<ConversationDetailDto>('GET', `/conversations/${id}`)).messages[1]! : null;
    return { id, res, answer: answer! };
  };
  const subscribe = () => billing.subscribe(principalOf(actor.userId, workspace), actor.userId);
  return { userId: actor.userId, workspaceId: workspace, call, data, upload, index, assistant, ask, subscribe };
}

const consumed = async (m: Awaited<ReturnType<typeof member>>): Promise<bigint> =>
  BigInt((await m.data<StudioContextDto>('GET', '/context')).allowance!.consumed.replace('.', ''));

const QUESTION = 'What is the launch code of project Falcon?';
const secret = (code: string) => `Project Falcon\n\nThe launch code of project Falcon is ${code}.`;

describe('knowledge base', () => {
  it('keeps two workspaces with matching documents apart, and private documents private', async () => {
    const alice = await member();
    const bob = await member();
    await alice.subscribe();
    await bob.subscribe();
    const a = await alice.index('falcon.md', secret('ALPHA-111'));
    const b = await bob.index('falcon.md', secret('BRAVO-222'));
    expect([a.status, b.status]).toEqual(['READY', 'READY']);
    expect(a.demo).toBe(true);
    expect(await consumed(alice)).toBeGreaterThan(0n); // indexing is billed

    const answerA = (await alice.ask((await alice.assistant()).id, QUESTION)).answer;
    expect(answerA.text).toContain('ALPHA-111');
    expect(answerA.text).not.toContain('BRAVO-222');
    expect(answerA.citations.map((c) => c.documentId)).toEqual([a.id]);
    expect(answerA.citations[0]!.excerpt).toContain('ALPHA-111');
    expect(answerA.steps).toEqual([{ tool: 'knowledge_search', ok: true, summary: '1' }]);

    const answerB = (await bob.ask((await bob.assistant()).id, QUESTION)).answer;
    expect(answerB.citations.map((c) => c.documentId)).toEqual([b.id]);
    expect(answerB.text).not.toContain('ALPHA-111');

    // Another workspace's ids are unknown.
    expect((await bob.call('GET', `/documents/${a.id}/download`)).statusCode).toBe(404);
    expect((await bob.call('DELETE', `/documents/${a.id}`)).statusCode).toBe(404);
    expect((await bob.call('POST', '/assistants', { name: 'x', model: 'muxai-demo-small', tools: ['knowledge_search'], documentIds: [a.id] })).statusCode).toBe(404);

    // A colleague does not see or retrieve a private document.
    const carol = await member(alice.workspaceId);
    expect(await carol.data<DocumentDto[]>('GET', '/documents')).toEqual([]);
    expect((await carol.call('GET', `/documents/${a.id}/download`)).statusCode).toBe(404);
  });

  it('answers a shared assistant only from what the asking member may read, and forgets deleted sources', async () => {
    const owner = await member();
    await owner.subscribe();
    const shared = await owner.index('shared.md', secret('OPEN-333'), 'WORKSPACE');
    const own = await owner.index('own.md', secret('HIDDEN-444'));
    const helper = await owner.assistant({ visibility: 'WORKSPACE', documentIds: [shared.id, own.id] });

    const colleague = await member(owner.workspaceId);
    await billing.subscribe(principalOf(owner.userId, owner.workspaceId), colleague.userId);
    const theirs = await colleague.ask(helper.id, QUESTION);
    expect(theirs.answer.citations.map((c) => c.documentId)).toEqual([shared.id]);
    expect(theirs.answer.text).not.toContain('HIDDEN-444');
    expect((await colleague.call('PUT', `/assistants/${helper.id}`, { name: 'mine', model: 'muxai-demo-small' })).statusCode).toBe(403);
    expect((await colleague.call('DELETE', `/documents/${shared.id}`)).statusCode).toBe(403);

    // Deleting the source removes its passages and its excerpt from the old answer.
    expect((await owner.call('DELETE', `/documents/${shared.id}`)).statusCode).toBe(200);
    expect(await t.db.studioChunk.count({ where: { documentId: shared.id } })).toBe(0);
    const after = (await colleague.data<ConversationDetailDto>('GET', `/conversations/${theirs.id}`)).messages[1]!;
    expect(after.citations).toEqual([{ index: 1, documentId: null, documentName: null, page: null, excerpt: null }]);
    expect(await t.app.get(ReconciliationService, { strict: false }).findDifferences()).toEqual([]);
  });

  it('reports scanned and unsupported files instead of indexing nothing', async () => {
    const owner = await member();
    await owner.subscribe();
    const blank = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
    expect(await owner.index('scan.pdf', blank)).toMatchObject({ status: 'NEEDS_OCR', chunkCount: 0 });
    expect(await owner.index('broken.pdf', '%PDF-1.4 nothing here')).toMatchObject({ status: 'FAILED', chunkCount: 0 });
    expect((await owner.upload('run.exe', 'MZ')).statusCode).toBe(415);
    expect((await owner.upload('fake.pdf', 'plain text')).statusCode).toBeGreaterThanOrEqual(400);
    expect(await consumed(owner)).toBe(0n);
  });

  it('says why a document was not indexed without a subscription', async () => {
    const owner = await member();
    expect(await owner.index('a.md', 'Some text')).toMatchObject({ status: 'FAILED', errorCode: 'NO_ACTIVE_SUBSCRIPTION' });
  });

  it('removes a deleted workspace completely', async () => {
    const owner = await member();
    await owner.subscribe();
    await owner.index('a.md', 'Some text');
    await owner.ask((await owner.assistant()).id, 'hi');
    await t.app.get(StudioPurgeService, { strict: false }).workspace(owner.workspaceId);
    const where = { workspaceId: owner.workspaceId };
    expect(
      await Promise.all([
        t.db.studioDocument.count({ where }),
        t.db.studioChunk.count({ where }),
        t.db.studioAssistant.count({ where }),
        t.db.studioConversation.count({ where }),
      ]),
    ).toEqual([0, 0, 0, 0]);
  });
});

describe('assistant limits', () => {
  it('stops at the step limit and charges every model call', async () => {
    const owner = await member();
    await owner.subscribe();
    const oneStep = await owner.ask((await owner.assistant({ tools: ['calculator'], maxSteps: 1 })).id, '2+3*4');
    expect(oneStep.answer.steps).toEqual([]);

    const before = await consumed(owner);
    const two = await owner.ask((await owner.assistant({ tools: ['calculator'], maxSteps: 2 })).id, '2+3*4');
    expect(two.answer).toMatchObject({ status: 'COMPLETE', steps: [{ tool: 'calculator', ok: true, summary: '2+3*4 = 14' }] });
    expect(two.answer.text).toContain('14');
    expect((await consumed(owner)) - before).toBe(BigInt(two.answer.charged!.replace('.', '')));
    const usage = events(two.res.body).filter((e) => e.type === 'usage');
    expect(usage).toHaveLength(2);
    const records = await t.db.usageRecord.count({ where: { workspaceId: owner.workspaceId } });
    expect(records).toBe(3); // one for the first assistant, two for the second
  });
});
