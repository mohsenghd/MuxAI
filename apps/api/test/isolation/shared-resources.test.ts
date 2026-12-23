// Acceptance Test B for Studio and billing reports, on real rows made by the real flows: real
// billing, demo provider, no fakes. Ann owns everything; Bob is a colleague, Adam their admin and
// Olga the admin of another workspace.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  type AssistantDto,
  type BillingOverviewDto,
  type ConversationDetailDto,
  type CreditAllocationsDto,
  type DocumentDto,
  type DownloadLinkDto,
  type MediaJobDto,
  type SubscriptionUsageReportDto,
  type UsageReportDto,
} from '@muxai/contracts';
import { StudioIngestJob } from '../../src/domains/studio/jobs/ingest.job.ts';
import { StudioMediaJobRunner } from '../../src/domains/studio/jobs/media.job.ts';
import {
  addMember,
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';
import { principalOf, setUpBilling } from '../studio/subscription.ts';
import { listRoutes } from './route-map.ts';

const STUDIO = '/api/studio';
const MODEL = 'muxai-demo-small';
const QUESTION = 'What is the launch code of project Falcon?';
const secret = (code: string) => `Project Falcon\n\nThe launch code of project Falcon is ${code}.`;
const PRIVATE_CODE = 'HIDDEN-444';
const SHARED_CODE = 'OPEN-333';
/** A complete one-pixel picture. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
type Target = [Method, string, object?];

describe('Test B: Studio resources and billing reports', () => {
  let t: TestApp;
  let wsA: string;
  let annActor: Actor;
  let bobActor: Actor;
  let adam: SessionClient;
  let ann: SessionClient;
  let bob: SessionClient;
  let olga: SessionClient;
  let bobKeyId: string;
  let olgaKeyId: string;
  let privateDoc: DocumentDto;
  let sharedDoc: DocumentDto;
  let privateAssistant: AssistantDto;
  let sharedAssistant: AssistantDto;
  let mediaJob: MediaJobDto;
  let editJob: MediaJobDto;
  let conversationId: string;
  let attachmentId: string;

  const data = async <T>(session: SessionClient, method: Method, url: string, body?: object): Promise<T> => {
    const res = await session.request(method, url, body);
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json<{ data: T }>().data;
  };
  const uploadTo = (session: SessionClient, url: string, name: string, body: string | Buffer, fields: Record<string, string> = {}) => {
    const boundary = 'isolation-boundary';
    const values = Object.entries(fields).map(
      ([key, value]) => `--${boundary}\r\ncontent-disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
    );
    const head = `${values.join('')}--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: text/plain\r\n\r\n`;
    return t.app.inject({
      method: 'POST',
      url,
      cookies: { [SESSION_COOKIE]: session.token },
      headers: {
        origin: t.env.WEB_ORIGIN,
        [CSRF_HEADER]: session.me.csrfToken,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([Buffer.from(head), Buffer.from(body), Buffer.from(`\r\n--${boundary}--\r\n`)]),
    });
  };
  /** Upload, then run the job the worker would run. */
  const indexed = async (name: string, text: string, visibility: string): Promise<DocumentDto> => {
    const res = await uploadTo(ann, `${STUDIO}/documents?visibility=${visibility}`, name, text);
    expect(res.statusCode, res.body).toBeLessThan(300);
    const { id } = res.json<{ data: DocumentDto }>().data;
    const payload = { documentId: id, userId: annActor.userId };
    await t.app.get(StudioIngestJob, { strict: false }).run({ workspaceId: wsA, payload });
    const doc = (await data<DocumentDto[]>(ann, 'GET', `${STUDIO}/documents`)).find((d) => d.id === id);
    expect(doc).toMatchObject({ status: 'READY', visibility });
    return doc as DocumentDto;
  };
  const ask = async (session: SessionClient, assistantId: string) => {
    const { id } = await data<{ id: string }>(session, 'POST', `${STUDIO}/conversations`, { model: MODEL, assistantId });
    const stream = await session.request('POST', `${STUDIO}/conversations/${id}/messages`, { text: QUESTION });
    expect(stream.statusCode, stream.body).toBe(200);
    const detail = await session.request('GET', `${STUDIO}/conversations/${id}`);
    const answer = detail.json<{ data: ConversationDetailDto }>().data.messages[1];
    if (!answer) throw new Error('no answer');
    return { id, answer, everything: stream.body + detail.body };
  };

  beforeAll(async () => {
    t = await startTestApp({ env: { MUXAI_MODE: 'demo' } });
    const billing = await setUpBilling(t.app);
    const adamActor = await createUser(t);
    wsA = await createWorkspaceWith(t, adamActor);
    annActor = await addMember(t, wsA);
    bobActor = await addMember(t, wsA);
    const olgaActor = await createUser(t);
    const wsB = await createWorkspaceWith(t, olgaActor);
    [adam, ann, bob, olga] = [
      await login(t, adamActor),
      await login(t, annActor),
      await login(t, bobActor),
      await login(t, olgaActor),
    ];
    const adminA = principalOf(adamActor.userId, wsA);
    const adminB = principalOf(olgaActor.userId, wsB);
    await billing.subscribe(adminA, annActor.userId);
    await billing.subscribe(adminA, bobActor.userId);
    await billing.fundWallet(adminA, '10000000');
    await billing.fundWallet(adminB, '10000000');
    for (const [actor, limit] of [
      [annActor, '5.000000000'],
      [bobActor, '7.000000000'],
    ] as const) {
      await data(adam, 'PUT', `/api/billing/budgets/members/${actor.userId}`, { limit, period: 'NONE' });
    }

    // Metered usage of Ann (1 request), Bob (2) and Olga (1), through keys they own.
    const spendAs = async (admin: SessionClient, actor: Actor, times: number) => {
      const created = await data<{ secret: string; apiKey: { id: string } }>(
        admin, 'POST', '/api/workspaces/current/api-keys', { name: `key of ${actor.userId}`, ownerUserId: actor.userId },
      );
      for (let i = 0; i < times; i += 1) {
        const res = await t.app.inject({
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { authorization: `Bearer ${created.secret}` },
          payload: { model: MODEL, max_tokens: 200, messages: [{ role: 'user', content: 'hello '.repeat(20 * (i + times)) }] },
        });
        expect(res.statusCode, res.body).toBe(200);
      }
      return created.apiKey.id;
    };
    await spendAs(adam, annActor, 1);
    bobKeyId = await spendAs(adam, bobActor, 2);
    olgaKeyId = await spendAs(olga, olgaActor, 1);

    privateDoc = await indexed('private-plan.md', secret(PRIVATE_CODE), 'PRIVATE');
    sharedDoc = await indexed('shared-plan.md', secret(SHARED_CODE), 'WORKSPACE');
    const assistant = (name: string, visibility: string) =>
      data<AssistantDto>(ann, 'POST', `${STUDIO}/assistants`, {
        name,
        model: MODEL,
        tools: ['knowledge_search'],
        documentIds: [privateDoc.id, sharedDoc.id],
        visibility,
      });
    privateAssistant = await assistant('Private helper', 'PRIVATE');
    sharedAssistant = await assistant('Shared helper', 'WORKSPACE');

    const { id: jobId } = await data<MediaJobDto>(ann, 'POST', `${STUDIO}/media/jobs`, {
      type: 'speech',
      model: 'muxai-demo-speech',
      text: 'A private recording',
    });
    const finished = async (id: string): Promise<MediaJobDto> => {
      await t.app.get(StudioMediaJobRunner, { strict: false }).run({ workspaceId: wsA, payload: { jobId: id } });
      const job = (await data<MediaJobDto[]>(ann, 'GET', `${STUDIO}/media/jobs`)).find((j) => j.id === id);
      expect(job).toMatchObject({ status: 'COMPLETE', files: [{ index: 0 }] });
      return job as MediaJobDto;
    };
    mediaJob = await finished(jobId);
    const edit = await uploadTo(ann, `${STUDIO}/media/image-edits`, 'private.png', PNG, {
      model: 'muxai-demo-image',
      prompt: 'make it blue',
    });
    expect(edit.statusCode, edit.body).toBe(201);
    editJob = await finished(edit.json<{ data: MediaJobDto }>().data.id);

    conversationId = (await ask(ann, privateAssistant.id)).id;
    const attached = await uploadTo(ann, `${STUDIO}/conversations/${conversationId}/attachments`, 'a.txt', 'attached');
    expect(attached.statusCode, attached.body).toBeLessThan(300);
    attachmentId = attached.json<{ data: { id: string } }>().data.id;
  });
  afterAll(async () => {
    await t.app.close();
  });

  const ids = () => ({
    document: privateDoc.id,
    assistant: privateAssistant.id,
    job: mediaJob.id,
    edit: editJob.id,
    conversation: conversationId,
    attachment: attachmentId,
  });
  type Ids = ReturnType<typeof ids>;
  const NOWHERE: Ids = { document: 'nope', assistant: 'nope', job: 'nope', edit: 'nope', conversation: 'nope', attachment: 'nope' };
  const targets = (r: Ids): Target[] => [
    ['PATCH', `${STUDIO}/documents/${r.document}`, { visibility: 'WORKSPACE' }],
    ['POST', `${STUDIO}/documents/${r.document}/retry`],
    ['GET', `${STUDIO}/documents/${r.document}/download`],
    ['DELETE', `${STUDIO}/documents/${r.document}`],
    ['PUT', `${STUDIO}/assistants/${r.assistant}`, { name: 'hijacked', model: MODEL }],
    ['DELETE', `${STUDIO}/assistants/${r.assistant}`],
    ['GET', `${STUDIO}/media/jobs/${r.job}/files/0`],
    ['POST', `${STUDIO}/media/jobs/${r.job}/cancel`],
    ['DELETE', `${STUDIO}/media/jobs/${r.job}`],
    ['GET', `${STUDIO}/media/jobs/${r.edit}/files/0`],
    ['POST', `${STUDIO}/media/jobs/${r.edit}/cancel`],
    ['DELETE', `${STUDIO}/media/jobs/${r.edit}`],
    ['GET', `${STUDIO}/conversations/${r.conversation}`],
    ['PATCH', `${STUDIO}/conversations/${r.conversation}`, { title: 'hijacked' }],
    ['POST', `${STUDIO}/conversations/${r.conversation}/messages`, { text: 'hi' }],
    ['POST', `${STUDIO}/conversations/${r.conversation}/regenerate`, {}],
    ['DELETE', `${STUDIO}/conversations/${r.conversation}`],
    ['DELETE', `${STUDIO}/attachments/${r.attachment}`],
  ];
  /** Everything of workspace A in Studio. */
  const snapshot = async () => {
    const query = { where: { workspaceId: wsA }, orderBy: { id: 'asc' } } as const;
    const rows = await Promise.all([
      t.db.studioDocument.findMany(query),
      t.db.studioAssistant.findMany(query),
      t.db.studioMediaJob.findMany(query),
      t.db.studioConversation.findMany(query),
      t.db.studioMessage.findMany(query),
      t.db.studioAttachment.findMany(query),
      t.db.studioChunk.count({ where: { workspaceId: wsA } }),
    ]);
    return JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
  };

  it('covers every Studio route that takes an ID', () => {
    const shape = (path: string) => path.replace(/\/nope(?=\/|$)/, '/:id').replace(/files\/0$/, 'files/:index');
    const tested = new Set(targets(NOWHERE).map(([method, url]) => `${method} ${shape(url)}`));
    tested.add(`POST ${STUDIO}/conversations/:id/attachments`); // multipart, below
    const withId = listRoutes(t).filter((r) => r.path.startsWith(STUDIO) && r.path.includes(':'));
    expect(withId.length).toBeGreaterThan(10);
    expect(withId.map((r) => r.name).filter((name) => !tested.has(name))).toEqual([]);
  });

  it.each([
    ['the admin of another workspace', () => olga],
    ['a colleague', () => bob],
    ['the admin of the same workspace', () => adam],
  ])('answers 404 to %s on private resources, as for unknown IDs, and changes nothing', async (_who, session) => {
    const before = await snapshot();
    const unknown = targets(NOWHERE);
    const failures: string[] = [];
    for (const [i, [method, url, body]] of targets(ids()).entries()) {
      const res = await session().request(method, url, body, { 'x-workspace-id': wsA });
      const same = await session().request(method, unknown[i]?.[1] ?? '', body);
      if (res.statusCode !== 404 || res.body !== same.body) failures.push(`${method} ${url}: ${res.statusCode} ${res.body}`);
    }
    const attach = await uploadTo(session(), `${STUDIO}/conversations/${conversationId}/attachments`, 'x.txt', 'x');
    if (attach.statusCode !== 404) failures.push(`attach: ${attach.statusCode} ${attach.body}`);
    expect(failures).toEqual([]);
    expect(await snapshot()).toBe(before);
  });

  it('lists nothing private to others, and nothing at all to another workspace', async () => {
    for (const list of ['documents', 'assistants', 'media/jobs', 'conversations']) {
      const url = `${STUDIO}/${list}?workspaceId=${wsA}&userId=${annActor.userId}`;
      const read = async (session: SessionClient) => {
        const res = await session.request('GET', url, undefined, { 'x-workspace-id': wsA });
        expect(res.statusCode, `${list}: ${res.body}`).toBe(200);
        return res;
      };
      expect((await read(olga)).json().data, list).toEqual([]);
      for (const session of [bob, adam]) {
        const { body } = await read(session);
        for (const id of Object.values(ids())) expect(body, list).not.toContain(id);
        expect(body, list).not.toContain(privateDoc.name);
      }
    }
  });

  it('refuses to build on the resources of somebody else', async () => {
    const failures: string[] = [];
    for (const session of [olga, bob]) {
      for (const [url, body] of [
        ['assistants', { name: 'x', model: MODEL, tools: ['knowledge_search'], documentIds: [privateDoc.id] }],
        ['conversations', { model: MODEL, assistantId: privateAssistant.id }],
      ] as const) {
        const res = await session.request('POST', `${STUDIO}/${url}`, body);
        if (res.statusCode !== 404) failures.push(`${url}: ${res.statusCode} ${res.body}`);
      }
    }
    const foreign = await olga.request('POST', `${STUDIO}/conversations`, { model: MODEL, assistantId: sharedAssistant.id });
    if (foreign.statusCode !== 404) failures.push(`shared assistant from outside: ${foreign.statusCode} ${foreign.body}`);
    expect(failures).toEqual([]);
  });

  it('binds document and media links to the member they were made for', async () => {
    for (const url of [`documents/${privateDoc.id}/download`, `media/jobs/${mediaJob.id}/files/0`, `media/jobs/${editJob.id}/files/0`]) {
      const link = await data<DownloadLinkDto>(ann, 'GET', `${STUDIO}/${url}`);
      const { pathname, search } = new URL(link.url, t.env.API_PUBLIC_URL);
      expect((await ann.request('GET', pathname + search)).statusCode, url).toBe(200);
      for (const session of [bob, adam, olga]) {
        expect((await session.request('GET', pathname + search)).statusCode, url).toBe(404);
      }
      expect((await t.app.inject({ url: pathname + search })).statusCode, url).toBe(401);
    }
  });

  it("answers a shared assistant without a trace of its author's private documents", async () => {
    // The author reads both, so the private text is really there to leak.
    expect((await ask(ann, sharedAssistant.id)).everything).toContain(PRIVATE_CODE);

    const { answer, everything } = await ask(bob, sharedAssistant.id);
    expect(answer.citations.map((c) => c.documentId)).toEqual([sharedDoc.id]);
    expect(everything).toContain(SHARED_CODE);
    for (const trace of [PRIVATE_CODE, privateDoc.id, privateDoc.name]) expect(everything).not.toContain(trace);
    const listed = await bob.request('GET', `${STUDIO}/assistants`);
    expect(listed.json<{ data: AssistantDto[] }>().data).toMatchObject([
      { id: sharedAssistant.id, canManage: false, documents: [{ id: sharedDoc.id }] },
    ]);

    // Only private documents attached: nothing is found, rather than something else being searched.
    const onlyPrivate = await data<AssistantDto>(ann, 'POST', `${STUDIO}/assistants`, {
      name: 'Only private',
      model: MODEL,
      tools: ['knowledge_search'],
      documentIds: [privateDoc.id],
      visibility: 'WORKSPACE',
    });
    const none = await ask(bob, onlyPrivate.id);
    expect(none.answer.citations).toEqual([]);
    for (const trace of [PRIVATE_CODE, privateDoc.id, privateDoc.name]) expect(none.everything).not.toContain(trace);
  });

  describe('billing', () => {
    const GROUPS = ['day', 'member', 'api_key', 'model'] as const;
    const claims = () => `workspaceId=${wsA}&userId=${bobActor.userId}`;
    const usage = (session: SessionClient, groupBy: string) =>
      data<UsageReportDto>(session, 'GET', `/api/billing/reports/usage?groupBy=${groupBy}&${claims()}`);

    it("shows a member only their own usage, never a colleague's rows or the organisation totals", async () => {
      const count = (userId: string) => t.db.usageRecord.count({ where: { workspaceId: wsA, userId } });
      const [ofAnn, ofBob] = [await count(annActor.userId), await count(bobActor.userId)];
      expect(ofAnn).toBeGreaterThan(1);
      expect(ofBob).toBeGreaterThan(1);
      for (const groupBy of GROUPS) {
        const all = await usage(adam, groupBy);
        const own = await usage(ann, groupBy);
        expect(all.totals.requests, groupBy).toBe(ofAnn + ofBob);
        expect(own.totals.requests, groupBy).toBe(ofAnn);
        expect(own.rows.reduce((sum, row) => sum + row.requests, 0), groupBy).toBe(ofAnn);
        const body = JSON.stringify(own);
        for (const foreign of [bobActor.userId, bobKeyId, all.totals.walletCharged, all.totals.allowanceUsed]) {
          expect(body, groupBy).not.toContain(foreign);
        }
      }
      expect((await usage(ann, 'member')).rows.map((r) => r.key)).toEqual([annActor.userId]);
    });

    it('shows a member only their own seat, budget and no wallet', async () => {
      const seats = await data<SubscriptionUsageReportDto>(ann, 'GET', `/api/billing/reports/subscriptions?${claims()}`);
      expect(new Set(seats.rows.map((r) => r.userId))).toEqual(new Set([annActor.userId]));
      const allSeats = await data<SubscriptionUsageReportDto>(adam, 'GET', '/api/billing/reports/subscriptions');
      expect(new Set(allSeats.rows.map((r) => r.userId))).toEqual(new Set([annActor.userId, bobActor.userId]));
      expect(JSON.stringify(seats)).not.toContain(allSeats.totalUsed);

      const credit = await data<CreditAllocationsDto>(ann, 'GET', `/api/billing/reports/credit-allocations?${claims()}`);
      expect(credit.wallet).toBeNull();
      expect(credit.members).toMatchObject([{ scopeId: annActor.userId, limit: '5.000000000' }]);
      const allCredit = await data<CreditAllocationsDto>(adam, 'GET', '/api/billing/reports/credit-allocations');
      expect(allCredit.wallet).not.toBeNull();
      expect(allCredit.members).toHaveLength(2);

      const overview = await data<BillingOverviewDto>(ann, 'GET', '/api/billing/overview');
      expect(overview.wallet).toBeNull();
      expect(overview.requests30d).toBe(1);
      const adminView = await data<BillingOverviewDto>(adam, 'GET', '/api/billing/overview');
      expect(adminView.wallet).not.toBeNull();
      expect(JSON.stringify(overview)).not.toContain(adminView.wallet?.available);
      expect((await ann.request('GET', '/api/billing/wallet')).statusCode).toBe(403);
    });

    it('keeps the reports of two workspaces apart', async () => {
      const report = await usage(olga, 'member');
      expect(report.rows.map((r) => r.key)).toEqual([olga.me.user.id]);
      expect(report.totals.requests).toBe(1);
      expect((await usage(olga, 'api_key')).rows.map((r) => r.key)).toEqual([olgaKeyId]);
      const rest = ['reports/subscriptions', 'reports/credit-allocations'].map((path) =>
        olga.request('GET', `/api/billing/${path}?${claims()}`),
      );
      for (const res of await Promise.all(rest)) {
        expect(res.statusCode).toBe(200);
        for (const id of [annActor.userId, bobActor.userId, wsA]) expect(res.body).not.toContain(id);
      }
    });
  });
});
