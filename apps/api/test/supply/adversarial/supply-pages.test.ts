// (g) Two workspaces and profile capacity that is dedicated to one of them: the pages of the operator
// about it are for operators only, they keep the two apart, and no way leads the other one to it.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DistributionPreviewDto, RoutingPlanDto } from '@muxai/contracts';
import { listRoutes } from '../../isolation/route-map.ts';
import { atSeller, contracted, syntheticModel, type Contracted } from './contracted-world.ts';
import { World, type Customer } from './world.ts';

let w: World;
let owner: Customer;
let stranger: Customer;
let modelId: string;
let own: Contracted;
beforeAll(async () => {
  w = await World.start();
  owner = await w.customer({ seats: true });
  stranger = await w.customer({ seats: true });
  modelId = await syntheticModel(w);
  const agreementId = await w.agreement(await w.supplierId(), { studioUseAllowed: true });
  // Both may use the pool: only the account itself says whose it is.
  own = await contracted(w, {
    customers: [owner, stranger],
    modelId,
    bundle: 100_000,
    agreementId,
  });
  await w.ok('PATCH', `/accounts/${own.accountId}`, { dedicatedWorkspaceId: owner.workspaceId });
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});

const accepted = async () => (await atSeller(w, own.accountId)).accepted;
const v1 = (c: Customer, url: string, payload: object) =>
  w.t.app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${c.apiKey}`, 'anthropic-version': '2023-06-01' },
    payload,
  });
const message = { role: 'user', content: 'Hello' };
const doors: Record<string, (c: Customer) => Promise<{ statusCode: number; body: string }>> = {
  chat: (c) => w.chat(c, { model: modelId }),
  'chat, streamed': (c) => w.chat(c, { model: modelId, stream: true }),
  responses: (c) =>
    v1(c, '/v1/responses', { model: modelId, input: 'Hello', max_output_tokens: 60 }),
  messages: (c) => v1(c, '/v1/messages', { model: modelId, max_tokens: 60, messages: [message] }),
  gemini: (c) =>
    v1(c, `/v1beta/models/${modelId}:generateContent`, {
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      generationConfig: { maxOutputTokens: 60 },
    }),
  'temporary chat': (c) =>
    c.member.request('POST', '/api/studio/temporary/messages', {
      model: modelId,
      messages: [{ role: 'user', text: 'Hello' }],
    }),
  playground: (c) =>
    c.admin.request('POST', '/api/studio/playground/run', {
      model: modelId,
      prompt: 'Hello',
      maxOutputTokens: 60,
    }),
};

it.each(Object.entries(doors))('%s reaches the account for its owner only', async (_, door) => {
  for (const mode of ['SHARED_ONLY', 'DEDICATED_WITH_SHARED_FALLBACK', 'DEDICATED_ONLY']) {
    await w.ok('PUT', `/workspace-profiles/${stranger.workspaceId}`, {
      segment: null,
      dataTags: [],
      dedicatedMode: mode,
    });
    const before = await accepted();
    const res = await door(stranger);
    expect(res.body, mode).not.toContain('"usage":{"input_tokens":2');
    expect(await accepted(), `${mode} ${res.body}`).toBe(before);
  }
  await w.ok('PUT', `/workspace-profiles/${owner.workspaceId}`, {
    segment: null,
    dataTags: [],
    dedicatedMode: 'DEDICATED_ONLY',
  });
  const before = await accepted();
  const res = await door(owner);
  expect(res.statusCode, res.body).toBeLessThan(300);
  expect(await accepted()).toBe(before + 1);
});

it('the simulator and the preview say the same as the gateway, for each workspace', async () => {
  const ask = async <T>(path: string, workspaceId: string) =>
    (await w.ok<T>('POST', `/routing/${path}`, {
      modelId,
      workspaceId,
      inputTokens: 26,
      maxOutputTokens: 60,
    })) as T;
  const refusal = 'not_dedicated_to_workspace';
  const plans = {
    owner: await ask<RoutingPlanDto>('simulate', owner.workspaceId),
    stranger: await ask<RoutingPlanDto>('simulate', stranger.workspaceId),
  };
  const candidate = ({ candidates }: RoutingPlanDto) =>
    candidates.find(({ accountId }) => accountId === own.accountId);
  expect(candidate(plans.owner)).toMatchObject({ eligible: true });
  expect(candidate(plans.stranger)).toMatchObject({ eligible: false, reason: refusal });
  const spread = {
    owner: await ask<DistributionPreviewDto>('preview-distribution', owner.workspaceId),
    stranger: await ask<DistributionPreviewDto>('preview-distribution', stranger.workspaceId),
  };
  const row = ({ rows }: DistributionPreviewDto) =>
    rows.find(({ accountId }) => accountId === own.accountId);
  expect(row(spread.owner)).toMatchObject({ requests: 100, excluded: null });
  expect(row(spread.stranger)).toMatchObject({ requests: 0, excluded: { reason: refusal } });
  expect(spread.stranger.unplaced).toBe(100);
  for (const path of ['simulate', 'preview-distribution']) {
    const res = await w.raw('POST', `/routing/${path}`, { modelId, workspaceId: 'nothing' });
    expect(res.statusCode, path).toBe(404);
  }
});

it('no page about capacity opens for a customer, by session or by key', async () => {
  const { accountId, poolId, agreementId, connectionId } = own;
  const ids: Record<string, string> = {
    accounts: accountId,
    pools: poolId,
    agreements: agreementId,
    connections: connectionId,
  };
  const opened: string[] = [];
  let tried = 0;
  for (const { method, path } of listRoutes(w.t)) {
    if (!path.startsWith('/api/admin/supply')) continue;
    const url = path
      .replace(/\/(\w[\w-]*)\/:\w+/g, (all, kind: string) =>
        ids[kind] ? `/${kind}/${ids[kind]}` : all,
      )
      .replaceAll(/:\w+/g, accountId);
    const body = method === 'GET' ? undefined : { modelId, workspaceId: owner.workspaceId };
    for (const [who, session] of Object.entries({
      admin: stranger.admin,
      member: stranger.member,
      owner: owner.admin,
    })) {
      const res = await session.request(method as 'GET', url, body);
      tried += 1;
      if (res.statusCode !== 403 && res.statusCode !== 404)
        opened.push(`${who} ${method} ${url}: ${res.statusCode}`);
      if (res.body.includes(own.termId)) opened.push(`${who} ${url} shows the account`);
    }
    for (const headers of [{ authorization: `Bearer ${owner.apiKey}` }, {}]) {
      const res = await w.t.app.inject({
        method: method as 'GET',
        url,
        headers,
        ...(body ? { payload: body } : {}),
      });
      tried += 1;
      if (res.statusCode !== 401 && res.statusCode !== 403)
        opened.push(
          `${headers.authorization ? 'key' : 'nobody'} ${method} ${url}: ${res.statusCode}`,
        );
    }
  }
  expect(tried).toBeGreaterThan(400);
  expect(opened).toEqual([]);
});

it('the figures of one account or pool have nothing of another one', async () => {
  const other = await contracted(w, {
    customers: [stranger],
    modelId: await syntheticModel(w),
    bundle: 7_000,
  });
  const read = async (path: string) => JSON.stringify(await w.ok('GET', path));
  for (const path of [
    `/accounts/${other.accountId}/service`,
    `/accounts/${other.accountId}/exposure`,
    `/accounts/${other.accountId}/reconciliation`,
    `/accounts/${other.accountId}/overage`,
    `/accounts/${other.accountId}/quota`,
    `/routing/pools/${other.poolId}/shares`,
    `/routing/drain?accountId=${other.accountId}`,
    `/routing/drain?poolId=${other.poolId}`,
  ]) {
    const text = await read(path);
    for (const id of [own.accountId, own.poolId, own.agreementId, owner.workspaceId])
      expect(text, path).not.toContain(id);
  }
  expect(await w.ok('GET', `/routing/pools/${other.poolId}/shares`)).toMatchObject({
    observedRequests: 0,
  });
  expect(await w.ok('GET', `/routing/pools/${own.poolId}/shares`)).toMatchObject({
    observedRequests: await accepted(),
  });
  for (const path of [
    '/accounts/nothing/service',
    '/accounts/nothing/exposure',
    '/accounts/nothing/reconciliation',
    '/routing/pools/nothing/shares',
  ])
    expect((await w.raw('GET', path)).statusCode, path).toBe(404);
});
