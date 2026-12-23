// Knowledge base and assistants with NO fakes: real gateway, demo provider and demo embeddings,
// real billing. The ingestion job is run directly (it only executes in the worker process).
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { readFileSync } from 'node:fs';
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
    await billing.subscribe(principalOf(alice.userId, alice.workspaceId), carol.userId);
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
    await owner.subscribe();
    const res = await owner.upload('a.md', 'Some text');
    const { id } = res.json<{ data: DocumentDto }>().data;
    // The seat is taken away while the file waits to be indexed.
    await billing.unassign(principalOf(owner.userId, owner.workspaceId), owner.userId);
    await t.app
      .get(StudioIngestJob, { strict: false })
      .run({ workspaceId: owner.workspaceId, payload: { documentId: id, userId: owner.userId } });
    expect(await t.db.studioDocument.findFirstOrThrow({ where: { id } })).toMatchObject({
      status: 'FAILED',
      errorCode: 'NO_ACTIVE_SUBSCRIPTION',
    });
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

describe('Persian documents', () => {
  // Stored with half-spaces (U+200C), Persian letters and Persian digits.
  const PERSIAN = '# پروژه سیمرغ\n\nرمز ورود کتابخانه مرکزی سیمرغ ۷۳۹۵ است و کتاب‌ها هر هفته بازبینی می‌شوند.';

  it('indexes a Persian Markdown file and finds it from a differently typed Persian question', async () => {
    const owner = await member();
    await owner.subscribe();
    // Unrelated sections, long enough that the file is split into several passages.
    const other = [
      'ساعت کاری دفتر از شنبه تا چهارشنبه، هشت صبح تا چهار بعدازظهر است و پنجشنبه‌ها تعطیل است.',
      'درخواست مرخصی باید دست‌کم سه روز پیش‌تر در سامانه منابع انسانی ثبت شود تا مدیر مستقیم آن را تأیید کند.',
      'پارکینگ طبقه منفی دو ویژه مهمانان است و کارکنان می‌توانند خودرو خود را در طبقه منفی یک بگذارند.',
      'غذاخوری هر روز ساعت دوازده باز می‌شود و فهرست غذای هفته بعد، هر چهارشنبه روی تابلو نصب خواهد شد.',
      'برای دریافت رایانه همراه، فرم تحویل تجهیزات را تکمیل کنید و آن را به واحد فناوری اطلاعات بسپارید.',
      'دوره آموزشی ایمنی و آتش‌نشانی سالی دو بار برگزار می‌شود و حضور همه همکاران در آن الزامی است.',
      'هزینه‌های مأموریت پس از ارائه اصل فاکتورها حداکثر تا پانزده روز بعد به حساب همکار واریز می‌شود.',
      'اتاق‌های جلسه را می‌توان از تقویم سازمانی رزرو کرد؛ رزروی که استفاده نشود پس از ده دقیقه آزاد می‌شود.',
      'بیمه تکمیلی خانواده از نخستین ماه استخدام فعال است و مدارک درمانی باید تا دو ماه تحویل شود.',
      'کارت ورود گم‌شده را فوری به نگهبانی گزارش دهید تا غیرفعال شود و کارت تازه برایتان صادر گردد.',
      'درخواست خرید لوازم اداری در پایان هر ماه جمع‌بندی و یک‌جا برای تأمین‌کننده ارسال می‌شود.',
      'خبرنامه داخلی، دستاوردهای تیم‌ها و برنامه رویدادهای فرهنگی فصل پیش رو را معرفی می‌کند.',
      'دورکاری با هماهنگی مدیر تا دو روز در هفته ممکن است، به شرط آنکه در ساعت‌های کاری در دسترس باشید.',
      'پیشنهادهای بهبود در صندوق مجازی ثبت می‌شوند و کمیته کیفیت هر فصل آن‌ها را بررسی می‌کند.',
      'گلدان‌های راهرو را شرکت خدماتی آبیاری می‌کند؛ لطفاً آن‌ها را جابه‌جا نکنید.',
    ].join('\n\n');
    const document = await owner.index('simorgh.md', `${PERSIAN}\n\n${other}`);
    expect(document.status).toBe('READY');
    expect(document.chunkCount).toBeGreaterThan(1);
    // The stored passages keep the author's characters.
    const stored = await t.db.studioChunk.findMany({ where: { documentId: document.id }, orderBy: { position: 'asc' } });
    expect(stored[0]!.text).toContain('۷۳۹۵');
    expect(stored[0]!.text).toContain('کتاب‌ها');

    // Arabic yeh and kaf, no half-space.
    const { answer } = await owner.ask((await owner.assistant()).id, 'رمز ورود كتابخانه مركزي سيمرغ چيست؟');
    expect(answer.citations[0]!.documentId).toBe(document.id);
    expect(answer.citations[0]!.excerpt).toContain('۷۳۹۵');
  });

  it('keeps the reading order of a mixed Persian and English PDF printed by Edge', async () => {
    const owner = await member();
    await owner.subscribe();
    const pdf = readFileSync(new URL('./fixtures/mixed-fa-en.pdf', import.meta.url));
    const document = await owner.index('arash.pdf', pdf);
    expect(document).toMatchObject({ status: 'READY' });
    const text = (await t.db.studioChunk.findMany({ where: { documentId: document.id }, orderBy: { position: 'asc' } }))
      .map((chunk) => chunk.text)
      .join('\n');
    expect(text).toContain('گزارش پروژه آرش');
    expect(text).toContain('رمز پرتاب پروژه آرش برابر ۴۸۲۱ است و تیم عملیات از سامانه MuxAI Gateway');
    expect(text).toContain('located in Tabriz. The review meeting');
    // The producer leaves the half-space out of the text layer; search ignores it anyway.
    expect(text).toContain('استفاده میکند');

    const { answer } = await owner.ask((await owner.assistant()).id, 'رمز پرتاب پروژه آرش چیست؟');
    expect(answer.citations[0]).toMatchObject({ documentId: document.id, page: 1 });
    expect(answer.citations[0]!.excerpt).toContain('۴۸۲۱');
  });
});

describe('assistant limits', () => {
  it('refuses an answer that could cost more than the limit before anything is billed', async () => {
    const owner = await member();
    await owner.subscribe();
    expect((await owner.call('POST', '/assistants', { name: 'x', model: 'muxai-demo-small', maxCostPerRun: '0.000000000' })).statusCode).toBe(400);
    const tight = await owner.assistant({ tools: [], maxCostPerRun: '0.000000001' });
    expect(tight.maxCostPerRun).toBe('0.000000001');
    const refused = await owner.ask(tight.id, 'hello');
    expect(refused.res.statusCode).toBe(409);
    expect(refused.res.json<{ error: { code: string } }>().error.code).toBe('ASSISTANT_COST_LIMIT');
    expect(await consumed(owner)).toBe(0n);

    const roomy = await owner.assistant({ tools: [], maxCostPerRun: '1.000000000' });
    const ok = await owner.ask(roomy.id, 'hello');
    expect(ok.answer.text.length).toBeGreaterThan(0);
    expect(await consumed(owner)).toBeGreaterThan(0n);
  });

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
