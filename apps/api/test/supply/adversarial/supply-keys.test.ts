// (d) A key bought under an agreement is used under that agreement only, and a key of a plan for people
// by nobody here: every way in, in every order, and everything that could show one afterwards.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listRoutes } from '../../isolation/route-map.ts';
import { contracted, PROFILE, syntheticModel, type Contracted } from './contracted-world.ts';
import { at, supplierName, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let modelId: string;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer({ seats: true });
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});
beforeEach(async () => {
  await w.control.contracted.faults({});
  await w.retireAll();
  modelId = await syntheticModel(w);
});

const admin = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'GET', path: string, body?: object) =>
  w.operator.request(method, `/api/admin${path}`, body);
const make = (extra: Partial<Parameters<typeof contracted>[1]> = {}) =>
  contracted(w, { customers: [customer], modelId, bundle: 5_000, ...extra });
async function provider(kind: string, baseUrl = 'https://metered.example.test/v1') {
  const res = await admin('POST', '/providers', { kind, name: `${kind} ${randomUUID()}`, baseUrl });
  expect([200, 201], res.body).toContain(res.statusCode);
  return res.json<{ data: { id: string } }>().data.id;
}
const store = (id: string, credentials: object) =>
  admin('PUT', `/providers/${id}/credentials`, { credentials });
const stored = async (id: string) =>
  (await w.t.db.gatewayProvider.findUniqueOrThrow({ where: { id } })).encryptedCredentials !== null;

describe('a key of the inventory under Providers', () => {
  const FIELDS: [kind: string, field: string, others: object][] = [
    ['openai_compatible', 'apiKey', {}],
    ['zai', 'apiKey', {}],
    ['deepseek', 'apiKey', {}],
    ['qwen', 'apiKey', {}],
    ['moonshot', 'apiKey', {}],
    ['openrouter', 'apiKey', {}],
    ['bedrock', 'secretAccessKey', { accessKeyId: 'AKIDEXAMPLE' }],
    ['bedrock', 'sessionToken', { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'other' }],
    ['vertex', 'serviceAccountJson', {}],
  ];

  it('is refused in every field of every kind, with any white space around it', async () => {
    const { apiKey } = await make({ activate: false });
    const wrong: string[] = [];
    for (const [kind, field, others] of FIELDS) {
      const id = await provider(kind);
      for (const value of [
        apiKey,
        ` ${apiKey} `,
        `\t${apiKey}\r\n`,
        `\u00a0${apiKey}\u2003`,
        `\ufeff${apiKey}`,
      ]) {
        const res = await store(id, { ...others, [field]: value });
        const { code } = res.json<{ error?: { code: string } }>().error ?? { code: 'none' };
        if (code !== 'CREDENTIAL_BELONGS_TO_SUPPLY' || (await stored(id)))
          wrong.push(`${kind}.${field} ${JSON.stringify(value.replace(apiKey, 'KEY'))}: ${code}`);
        expect(res.body).not.toContain(apiKey);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('stays refused after it was replaced, removed, or its account was archived', async () => {
    const own = await make({ activate: false, seller: { keys: 3 } });
    const path = `/accounts/${own.accountId}`;
    const id = await provider('openai_compatible');
    const refused = async (key: string) =>
      expect((await store(id, { apiKey: key })).json(), 'refused').toMatchObject({
        error: { code: 'CREDENTIAL_BELONGS_TO_SUPPLY' },
      });
    const second = `synk_${supplierName(own.accountId)}_${randomUUID().replaceAll('-', '')}`;
    await w.ok('PUT', `${path}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: second } },
    });
    await refused(own.apiKey);
    await refused(second);
    await w.raw('DELETE', `${path}/credential`);
    await refused(second);
    const archived = await w.raw('POST', `${path}/archive`, { reason: 'over' });
    expect(archived.statusCode, archived.body).toBeLessThan(300);
    await refused(own.apiKey);
    await refused(second);
  });

  it('is not taken by any other call, and never kept by accident', async () => {
    const { apiKey } = await make({ activate: false });
    const { data } = (
      await admin('POST', '/providers', {
        kind: 'openai_compatible',
        name: `Extra ${randomUUID()}`,
        baseUrl: 'https://metered.example.test/v1',
        credentials: { apiKey },
        apiKey,
      })
    ).json<{ data: { id: string; credentials: { configured: boolean } } }>();
    expect(data.credentials.configured).toBe(false);
    const { id } = data;
    for (const body of [
      { credentials: { apiKey } },
      { apiKey, name: 'x' },
      { options: { apiKey } },
      { options: { headers: { authorization: `Bearer ${apiKey}` } } },
      { baseUrl: `https://${apiKey.replaceAll('_', '-')}@metered.example.test/v1` },
      { baseUrl: `https://metered.example.test/v1?key=${apiKey}` },
      { baseUrl: `https://metered.example.test/v1/${apiKey}` },
      { name: apiKey },
    ]) {
      const res = await admin('PATCH', `/providers/${id}`, body);
      const row = await w.t.db.gatewayProvider.findUniqueOrThrow({ where: { id } });
      expect(row.encryptedCredentials).toBeNull();
      expect(
        JSON.stringify(row),
        `${JSON.stringify(Object.keys(body))} ${res.statusCode}`,
      ).not.toContain(apiKey);
    }
  });

  it('that is an ordinary provider key already does not become a supply key as well', async () => {
    const own = await make({ activate: false, seller: { keys: 2 } });
    const secret = `synk_${supplierName(own.accountId)}_${randomUUID().replaceAll('-', '')}`;
    const id = await provider('openai_compatible');
    expect((await store(id, { apiKey: secret })).statusCode).toBe(200);
    const res = await w.raw('PUT', `/accounts/${own.accountId}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: secret } },
    });
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(400);
    expect(res.body).toContain('CREDENTIAL_OF_PROVIDER');
    expect(res.body).not.toContain(secret);
    expect(await stored(id)).toBe(true);
  });

  it('entered on both sides at the same moment is on one side only', async () => {
    const own = await make({ activate: false });
    for (let round = 0; round < 8; round += 1) {
      const secret = `synk_${supplierName(own.accountId)}_${randomUUID().replaceAll('-', '')}`;
      const id = await provider('openai_compatible');
      const [ordinary, supply] = await Promise.all([
        store(id, { apiKey: secret }),
        w.raw('PUT', `/accounts/${own.accountId}/credential`, {
          credential: { kind: 'API_KEY', fields: { apiKey: secret } },
        }),
      ]);
      const refusals = [ordinary, supply].filter(({ statusCode }) => statusCode >= 300);
      expect(refusals, `round ${round}`).toHaveLength(1);
      expect(refusals[0]!.body).toMatch(/CREDENTIAL_BELONGS_TO_SUPPLY|CREDENTIAL_OF_PROVIDER/);
    }
  });
});

describe('a key of a plan for people', () => {
  const KEYS = { 'sk-sp-': 'qwen', 'sk-kimi-': 'moonshot' };
  it.each(Object.entries(KEYS))('%s is refused by the vendor kind', async (prefix, kind) => {
    const id = await provider(kind);
    for (const space of ['', '  ', '\ufeff']) {
      const key = `${space}${prefix}${randomUUID()}`;
      const res = await store(id, { apiKey: key });
      expect(res.json()).toMatchObject({ error: { code: 'INTERACTIVE_PLAN_KEY' } });
      expect(await stored(id)).toBe(false);
    }
  });

  it('is refused by a generic connection to that vendor as well', async () => {
    const wrong: string[] = [];
    for (const [prefix, address] of [
      ['sk-kimi-', 'https://api.moonshot.ai/v1'],
      ['sk-kimi-', 'https://api.kimi.com/coding/v1'],
      ['sk-sp-', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
      ['sk-sp-', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
    ] as const) {
      const created = await admin('POST', '/providers', {
        kind: 'openai_compatible',
        name: `Generic ${randomUUID()}`,
        baseUrl: address,
      });
      if (created.statusCode >= 300) continue; // refused by its address already
      const { id } = created.json<{ data: { id: string } }>().data;
      // A new key each time: one that is in the inventory already is refused for another reason.
      const res = await store(id, { apiKey: `${prefix}${randomUUID()}` });
      const { code } = res.json<{ error?: { code: string } }>().error ?? { code: 'stored' };
      if (code !== 'INTERACTIVE_PLAN_KEY') wrong.push(`${prefix} at ${address}: ${code}`);
    }
    expect(wrong).toEqual([]);
  });

  it('has no connection to its own address under Providers', async () => {
    const wrong: string[] = [];
    for (const [kind, address] of [
      ['zai', 'https://api.z.ai/api/coding/paas/v4'],
      ['openai_compatible', 'https://api.z.ai/api/coding/paas/v4'],
      ['anthropic', 'https://api.z.ai/api/anthropic'],
      ['moonshot', 'https://api.kimi.com/coding/v1'],
      ['openai_compatible', 'https://api.kimi.com/coding/v1'],
      ['qwen', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
    ] as const) {
      const created = await admin('POST', '/providers', {
        kind,
        name: `Plan ${randomUUID()}`,
        baseUrl: address,
      });
      const says = (step: string, res: { statusCode: number; body: string }) => {
        if (res.statusCode < 400 || !res.body.includes('INTERACTIVE_PLAN_ADDRESS'))
          wrong.push(`${step} ${kind} ${address}: ${res.statusCode}`);
      };
      says('create', created);
      // Where the vendor has both on one server, nothing but the path says what it is.
      const { hostname } = new URL(address);
      const id =
        hostname === 'api.z.ai'
          ? await provider(kind, 'https://api.z.ai/api/paas/v4')
          : await provider(kind);
      says('edit', await admin('PATCH', `/providers/${id}`, { baseUrl: address }));
      // A row from before this rule.
      await w.t.db.gatewayProvider.update({ where: { id }, data: { baseUrl: address } });
      says('enable', await admin('PATCH', `/providers/${id}`, { enabled: true }));
    }
    expect(wrong).toEqual([]);
  });
});

/** Every column of every table that contains the text. */
async function storedIn(text: string): Promise<string[]> {
  const columns = await w.t.db.$queryRaw<{ table: string; column: string }[]>`
    SELECT c.table_name AS "table", c.column_name AS "column"
      FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`;
  const found: string[] = [];
  for (const { table, column } of columns) {
    const [row] = await w.t.db.$queryRawUnsafe<{ hit: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM "${table}" WHERE position($1 IN "${column}"::text) > 0) AS hit`,
      text,
    );
    if (row?.hit) found.push(`${table}.${column}`);
  }
  return found;
}

it('a login to a portal is no access: no secret, no way into service, imported or not', async () => {
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const { id: connectionId } = await w.ok('POST', '/connections', {
    name: `Portal ${randomUUID()}`,
    agreementId,
    ...PROFILE,
    commercialMode: 'BUNDLE',
    accessMethod: 'PORTAL_LOGIN_ONLY',
  });
  const reference = randomUUID();
  const { data } = (
    await w.raw('POST', '/accounts/import', {
      dryRun: false,
      csv: `displayName,agreementId,providerId,supplyType,supplierAccountReference\nPortal,${agreementId},${connectionId},SUBSCRIPTION_CAPACITY,${reference}`,
    })
  ).json<{ data: object }>();
  const account = await w.t.db.supplyAccount.findFirst({ where: { agreementId } });
  expect(account, JSON.stringify(data)).not.toBeNull();
  const path = `/accounts/${account!.id}`;
  const secret = `canary${randomUUID()}`;
  const attestation = { evidence: 'SELLER_CONFIRMATION', reference: 'letter 12' };
  for (const [method, url, body] of [
    ['PUT', `${path}/credential`, { credential: { kind: 'API_KEY', fields: { apiKey: secret } } }],
    ['POST', `${path}/transition`, { to: 'READY', reason: 'x' }],
    ['POST', `${path}/transition`, { to: 'READY', reason: 'x', attestation }],
    ['POST', `${path}/transition`, { to: 'ACTIVE', reason: 'x' }],
    ['POST', `${path}/routing`, { enabled: true }],
    ['POST', `/connections/${connectionId}/enabled`, { enabled: true }],
  ] as const) {
    const res = await w.raw(method, url, body);
    expect(res.statusCode, `${url} ${JSON.stringify(body)}: ${res.body}`).toBeGreaterThanOrEqual(
      400,
    );
  }
  expect(await storedIn(secret)).toEqual([]);
  expect(
    await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id: account!.id } }),
  ).toMatchObject({ state: 'PENDING_SETUP', routingEnabled: false });
});

describe('the key and the seller of profile capacity', () => {
  it('are in nothing a customer sees, and the key is in no page, log line or table', async () => {
    const agreementId = await w.agreement(await w.supplierId(), {
      name: 'Zirkonia contract',
      studioUseAllowed: true,
      overflowCap: '0.01',
    });
    const secret = `canary${randomUUID().replaceAll('-', '')}`;
    const own: Contracted = await make({
      mode: 'HYBRID',
      bundle: 300,
      agreementId,
      seller: { secrets: [secret] },
    });
    const { host, port } = new URL(w.supplier.url);
    const names = [secret, own.apiKey, own.accountId, own.connectionId, own.poolId, agreementId];
    names.push(
      supplierName(own.accountId),
      'Zirkonia',
      host,
      port,
      '/contracted',
      'policy_restricted',
    );
    names.push('bundle_exhausted', 'shared_quota_exhausted', 'synthetic-contracted');
    const fields =
      /"(\w*suppl\w*|capacity\w*|agreement\w*|poolId|costBasis|costRate\w*|landed\w*|providerId|routeId|quotaGroup\w*|failureClass|overage\w*|overflow\w*|commercialMode|profileId|bundle\w*)"\s*:/i;
    const seen: string[] = [];
    const inspect = (where: string, res: { body: string; headers: object }) => {
      const text = `${JSON.stringify(res.headers)}\n${res.body}`;
      for (const name of names) if (text.includes(name)) seen.push(`${where}: ${name}`);
      const field = fields.exec(res.body);
      if (field) seen.push(`${where}: field ${field[1]}`);
    };
    const run = async (label: string) => {
      const body = { model: modelId, max_tokens: 60 };
      for (const stream of [false, true])
        inspect(`${label} chat ${stream}`, await w.chat(customer, { ...body, stream }));
      inspect(
        `${label} messages`,
        await w.t.app.inject({
          method: 'POST',
          url: '/v1/messages',
          headers: {
            authorization: `Bearer ${customer.apiKey}`,
            'anthropic-version': '2023-06-01',
          },
          payload: { ...body, messages: [{ role: 'user', content: 'Hello' }] },
        }),
      );
      inspect(
        `${label} playground`,
        await customer.admin.request('POST', '/api/studio/playground/run', {
          model: modelId,
          prompt: 'Hello',
          maxOutputTokens: 60,
        }),
      );
    };
    // The answer of the fixture itself contains the name of its model, which is what it is for.
    await run('working');
    for (const fault of [
      { policyRestriction: true },
      { invalidKey: true },
      { regionMismatch: true },
      { rateLimit: { resetSeconds: 60 } },
      { sharedQuotaExhausted: true },
      { serverError: 503 },
      { malformedBody: true },
      { streamCut: { afterTokens: 3 } },
    ]) {
      await w.control.contracted.faults(fault);
      await w.raw('POST', `/accounts/${own.accountId}/verify`);
      await w.raw('POST', `/accounts/${own.accountId}/refresh-quota`);
      await run(Object.keys(fault)[0]!);
    }
    await w.control.contracted.faults({});

    const { requestId } = await w.t.db.gatewayRequest
      .findFirstOrThrow({ where: { workspaceId: customer.workspaceId } })
      .then(({ id }) => ({ requestId: id }));
    const routes = listRoutes(w.t);
    let read = 0;
    for (const { path, name, method, access } of routes) {
      if (method !== 'GET' || ['operator', 'api_key'].includes(access)) continue;
      const url = path.replace(':kind', 'usage').replace(/:\w+/, requestId).replace(/:\w+/g, '0');
      const query = /report|usage|export/.test(path)
        ? `?from=${encodeURIComponent(at(-2))}&to=${encodeURIComponent(at(1))}`
        : '';
      for (const session of [customer.admin, customer.member]) {
        let res = await session.request('GET', `${url}${query}`);
        if (res.statusCode === 400) res = await session.request('GET', url);
        if (res.statusCode === 200) read += 1;
        inspect(name, res);
      }
    }
    expect(read).toBeGreaterThan(30);
    expect([...new Set(seen)]).toEqual([]);

    // Operators see the seller, and never the key.
    const ids: Record<string, string> = {
      accounts: own.accountId,
      agreements: own.agreementId,
      pools: own.poolId,
      connections: own.connectionId,
    };
    const leaks: string[] = [];
    let pages = 0;
    for (const { path, method, access } of routes) {
      if (method !== 'GET' || access !== 'operator') continue;
      const url = path.replace(/:\w+/g, ids[path.split('/')[4] ?? ''] ?? own.connectionId);
      const res = await w.operator.request('GET', url);
      if (res.statusCode === 200) pages += 1;
      if (res.body.includes(secret)) leaks.push(path);
    }
    for (const requestedPath of ['/routing/simulate', '/routing/preview-distribution']) {
      const res = await w.raw('POST', requestedPath, {
        modelId,
        workspaceId: customer.workspaceId,
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      if (res.body.includes(secret)) leaks.push(requestedPath);
    }
    expect(pages).toBeGreaterThan(50);
    expect(leaks).toEqual([]);
    expect(
      w.t
        .logs()
        .split('\n')
        .filter((line) => line.includes(secret)),
    ).toEqual([]);
    expect(await storedIn(secret)).toEqual([]);
  }, 120_000);
});
