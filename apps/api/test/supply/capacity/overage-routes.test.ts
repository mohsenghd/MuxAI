// The operator routes that decide how far use beyond a prepaid amount can go: bundles, what is
// confirmed about the seller, overflow caps, balance thresholds.
import { describe, expect, it } from 'vitest';
import {
  balanceThresholdSchema,
  overflowCapSchema,
  quotaDefinitionSchema,
  sellerStopConfirmationSchema,
  supplyOverageSchema,
} from '@muxai/contracts';
import type {
  AccountOverageFacts,
  BalanceThresholdDto,
  OverflowCapDto,
  QuotaDefinitionDto,
  SellerStopConfirmationDto,
  SessionPrincipal,
  SupplyOverageDto,
} from '@muxai/contracts';
import {
  DAY,
  define,
  held,
  HOUR,
  inParallel,
  MODEL,
  request,
  START,
  success,
  uid,
  usage,
  useEngine,
} from './harness.ts';

const { world, engine } = useEngine();

const operator: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 'session',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';
async function call<T>(method: Method, url: string, payload?: object, principal = operator) {
  const res = await engine().app.inject({
    method,
    url: `/api/admin/supply/${url}`,
    headers: { 'x-test-principal': JSON.stringify(principal) },
    ...(payload ? { payload } : {}),
  });
  const { data, error } = res.json<{
    data: T;
    error?: { code: string; details?: Record<string, unknown> };
  }>();
  return { status: res.statusCode, data, code: error?.code, details: error?.details };
}
const at = (ms: number) => new Date(world.now.getTime() + ms).toISOString();

const facts = (over: Partial<AccountOverageFacts> = {}): AccountOverageFacts => ({
  commercialMode: 'BUNDLE',
  overage: 'AUTOMATIC_METERED',
  supplierHardStopAvailable: true,
  quotaReport: false,
  chargeUnits: ['TOKENS_TOTAL'],
  modelIds: [MODEL],
  exclusiveUse: true,
  overflowCap: null,
  ...over,
});
const USD = 1_000_000_000n;
const hybrid = (cap: bigint | null) => facts({ commercialMode: 'HYBRID', overflowCap: cap });

const bundle = (scopeId: string, over: object = {}) => ({
  scope: 'ACCOUNT',
  scopeId,
  unit: 'TOKENS_TOTAL',
  window: { kind: 'FIXED', renews: false, anchorAt: at(0), seconds: 400 * 86_400 },
  allowance: '1000',
  overflowMetered: true,
  ...over,
});
const zero = (over: object = {}) => ({
  kind: 'SELLER_BALANCE',
  balances: [{ currency: 'CNY', total: '0.00' }],
  exposure: '0',
  noAutoRecharge: true,
  noCreditLine: true,
  noOtherUse: true,
  asOf: at(0),
  reason: 'read on the billing page',
  ...over,
});
const stop = (over: object = {}) => ({
  kind: 'HARD_STOP_ENABLED',
  asOf: at(0),
  reason: 'read on the settings page',
  ...over,
});
const confirmed = async (accountId: string, body: object) => {
  const res = await call<SellerStopConfirmationDto>(
    'POST',
    `accounts/${accountId}/overage/confirmations`,
    body,
  );
  expect(res.status, JSON.stringify(res)).toBe(201);
  return sellerStopConfirmationSchema.parse(res.data);
};
const overage = async (accountId: string) =>
  supplyOverageSchema.parse(
    (await call<SupplyOverageDto>('GET', `accounts/${accountId}/overage`)).data,
  );
const reasonOf = async (accountId: string) => {
  const result = await engine().capacity.reserve(request(accountId));
  if (result.ok) await engine().capacity.release(result.reservationId, 'test');
  return result.ok ? null : result.reason;
};

describe('a bundle', () => {
  it('is recorded once per limit, topped up, and replaced only after it is archived', async () => {
    const account = world.account();
    const results = await inParallel(8, () =>
      call<QuotaDefinitionDto>('POST', 'quota-definitions', bundle(account)),
    );
    const [created] = results.filter(({ status }) => status === 201);
    const refused = results.filter(({ status }) => status !== 201);
    expect(refused.map(({ code }) => code)).toEqual(Array(7).fill('BUNDLE_EXISTS'));
    const first = quotaDefinitionSchema.parse(created!.data);
    expect(refused[0]!.details).toEqual({ definitionId: first.id });
    expect(first).toMatchObject({
      window: { kind: 'FIXED', renews: false, anchorAt: START.toISOString() },
      overflowMetered: true,
      reportToleranceBps: 100,
    });
    const topUp = await call<QuotaDefinitionDto>('PATCH', `quota-definitions/${first.id}`, {
      allowance: '1500',
    });
    expect(topUp.data.allowance).toBe('1500');
    // Another unit, other models or a renewing limit is another limit.
    for (const over of [
      { unit: 'REQUESTS' },
      { modelIds: [MODEL] },
      { window: { kind: 'FIXED', seconds: 60 } },
    ])
      expect((await call('POST', 'quota-definitions', bundle(account, over))).status).toBe(201);
    await call('POST', `quota-definitions/${first.id}/archive`);
    expect((await call('POST', 'quota-definitions', bundle(account))).status).toBe(201);
  });

  it('needs its start; only a bundle is longer than a year', async () => {
    const account = world.account();
    for (const window of [
      { kind: 'FIXED', renews: false, seconds: 86_400 },
      { kind: 'FIXED', seconds: 400 * 86_400 },
      { kind: 'ROLLING', renews: false, seconds: 60 },
    ])
      expect(
        await call('POST', 'quota-definitions', bundle(account, { window })),
        JSON.stringify(window),
      ).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });
});

describe('what is confirmed about the seller', () => {
  it('opens the gate for as long as it is fresh, and says who said it and until when', async () => {
    const account = world.account({ overage: facts() });
    await define(engine().db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      renews: false,
      anchorAt: START,
      windowSeconds: 30 * 86_400,
      allowance: 100_000n,
    });
    expect(await overage(account)).toMatchObject({
      underGate: true,
      gaps: ['NO_SUPPLIER_HARD_STOP', 'STALE_SNAPSHOT_ALLOWED', 'NO_SUPPLIER_USAGE_REPORT'],
      confirmations: [],
    });
    expect(await reasonOf(account)).toBe('overage_uncontrolled');
    for (const [say, hours] of [
      [zero, 24],
      [() => stop({ validForHours: 48 }), 48],
    ] as const) {
      const entry = await confirmed(account, say());
      expect(entry).toMatchObject({
        status: 'IN_FORCE',
        byUserId: 'op',
        createdBy: { userId: 'op', name: 'name of op' },
        validUntil: at(hours * HOUR),
      });
      expect(world.audits.at(-1)).toMatchObject({
        action: 'supply.seller_stop_confirmed',
        metadata: { kind: entry.kind, reason: entry.reason },
      });
      expect((await overage(account)).gaps).toEqual([]);
      expect(await reasonOf(account)).toBeNull();
      world.advance(hours * HOUR);
      expect((await overage(account)).confirmations[0]).toMatchObject({ status: 'EXPIRED' });
      expect(await reasonOf(account)).toBe('overage_uncontrolled');
    }
  });

  it('is refused when it is old, from the future, not documented or does not add up', async () => {
    const account = world.account({ overage: facts({ supplierHardStopAvailable: false }) });
    const plain = world.account();
    const cases: [object, number, string][] = [
      [stop(), 409, 'HARD_STOP_NOT_DOCUMENTED'],
      [zero({ asOf: at(1) }), 400, 'VALIDATION_ERROR'],
      [zero({ asOf: at(-24 * HOUR) }), 400, 'CONFIRMATION_EXPIRED'],
      [zero({ validForHours: 169 }), 400, 'VALIDATION_ERROR'],
      [zero({ balances: [{ currency: 'CNY', total: '0.01' }] }), 400, 'BALANCE_NOT_ZERO'],
      [zero({ balances: [{ currency: 'CNY', total: '-3' }] }), 400, 'BALANCE_NOT_ZERO'],
      // Each statement has to be made: nobody else spends, nothing refills.
      [zero({ noOtherUse: false }), 400, 'VALIDATION_ERROR'],
      [zero({ noOtherUse: undefined }), 400, 'VALIDATION_ERROR'],
      [zero({ noAutoRecharge: false }), 400, 'VALIDATION_ERROR'],
      [zero({ reason: 'password: hunter2' }), 400, 'SECRET_NOT_ALLOWED'],
    ];
    for (const [body, status, code] of cases)
      expect(
        await call('POST', `accounts/${account}/overage/confirmations`, body),
        JSON.stringify(body),
      ).toMatchObject({ status, code });
    expect(await call('POST', `accounts/${plain}/overage/confirmations`, zero())).toMatchObject({
      status: 409,
      code: 'NO_SUPPLIER_PROFILE',
    });
    expect(await call('POST', 'accounts/none/overage/confirmations', zero())).toMatchObject({
      status: 404,
    });
    expect(await engine().db.supplyOverageControl.count()).toBe(0);
    // A credit line is a debt the seller allows: no stop.
    await confirmed(account, zero({ noCreditLine: false }));
    expect((await overage(account)).gaps).toContain('NO_SUPPLIER_HARD_STOP');
  });

  it('ends at once when it is withdrawn, also for a request that was not sent yet', async () => {
    const { capacity, db } = engine();
    const account = world.account({ overage: facts() });
    await define(db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      renews: false,
      anchorAt: START,
      windowSeconds: 30 * 86_400,
      allowance: 100_000n,
    });
    const url = `accounts/${account}/overage/withdraw`;
    const body = { kind: 'SELLER_BALANCE', reason: 'the seller changed the terms' };
    expect(await call('POST', url, body)).toMatchObject({ code: 'NOTHING_TO_WITHDRAW' });
    await confirmed(account, zero());
    const waiting = held(await capacity.reserve(request(account)));
    const sent = held(await capacity.reserve(request(account)));
    expect(await capacity.markDispatched(sent)).toBe(true);
    world.advance(1_000);
    // Somebody the directory does not know any more keeps the ID and has no name.
    expect(await call('POST', url, body, { ...operator, userId: 'gone' })).toMatchObject({
      status: 200,
      data: { status: 'WITHDRAWN', createdBy: { userId: 'gone', name: null } },
    });
    expect(await capacity.markDispatched(waiting)).toBe(false);
    expect(await reasonOf(account)).toBe('overage_uncontrolled');
    // What was read before the withdrawal does not undo it.
    expect(
      await call('POST', `accounts/${account}/overage/confirmations`, zero({ asOf: at(-1) })),
    ).toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
    await capacity.settle(success(sent, usage({ inputTokens: 5 })));
    await capacity.release(waiting, 'not sent');
    world.advance(1_000);
    await confirmed(account, zero());
    expect(await reasonOf(account)).toBeNull();
    const history = await call<SellerStopConfirmationDto[]>(
      'GET',
      `accounts/${account}/overage/confirmations`,
    );
    expect(history.data.map(({ status }) => status)).toEqual([
      'IN_FORCE',
      'WITHDRAWN',
      'SUPERSEDED',
    ]);
    const op = { userId: 'op', name: 'name of op' };
    expect(history.data.map(({ createdBy }) => createdBy)).toEqual([
      op,
      { userId: 'gone', name: null },
      op,
    ]);
    expect((await overage(account)).confirmations.map(({ createdBy }) => createdBy)).toEqual([op]);
  });

  it('never leaves a request admitted after a withdrawal, twenty times over', async () => {
    const { capacity, db } = engine();
    for (let round = 0; round < 20; round += 1) {
      const account = world.account({ overage: facts() });
      await define(db, {
        scopeId: account,
        unit: 'TOKENS_TOTAL',
        renews: false,
        anchorAt: START,
        windowSeconds: 30 * 86_400,
        allowance: 100_000n,
      });
      await confirmed(account, zero());
      const [results] = await Promise.all([
        inParallel(6, () => capacity.reserve(request(account))),
        call('POST', `accounts/${account}/overage/withdraw`, {
          kind: 'SELLER_BALANCE',
          reason: 'stop now',
        }),
      ]);
      // Whoever got in before it is not sent after it.
      for (const result of results)
        if (result.ok) {
          expect(await capacity.markDispatched(result.reservationId)).toBe(false);
          await capacity.release(result.reservationId, 'not sent');
        } else expect(result.reason).toBe('overage_uncontrolled');
    }
  });
});

describe('overflow caps', () => {
  const body = (scopeId: string, cap: string, over: object = {}) => ({
    scope: 'ACCOUNT',
    scopeId,
    cap,
    validTo: at(30 * DAY),
    reason: 'operating limit',
    ...over,
  });
  const create = (input: object) => call<OverflowCapDto>('POST', 'overflow-caps', input);

  it('stay within what the agreement leaves', async () => {
    const account = world.account({ overage: hybrid(100n * USD) });
    const { agreementId } = world.scopes(account);
    await engine().db.supplyOverflowCap.create({
      data: {
        scope: 'AGREEMENT',
        scopeId: agreementId,
        validFrom: START,
        createdAt: START,
        updatedAt: START,
      },
    });
    await engine().db.supplyOverflowCap.updateMany({ data: { spentCost: 30n * USD } });
    expect(await create(body(account, '70.000000001'))).toMatchObject({
      status: 409,
      code: 'OVERFLOW_CAP_ABOVE_AGREEMENT',
      details: { left: '70.000000000' },
    });
    const created = await create(body(account, '70'));
    expect(created.status).toBe(201);
    expect(overflowCapSchema.parse(created.data)).toMatchObject({
      cap: '70.000000000',
      room: '70.000000000',
      createdByUserId: 'op',
      createdBy: { userId: 'op', name: 'name of op' },
    });
    const listed = await call<OverflowCapDto[]>('GET', 'overflow-caps');
    // Nobody created the counter of the agreement.
    expect(
      Object.fromEntries(listed.data.map(({ scope, createdBy }) => [scope, createdBy])),
    ).toEqual({ ACCOUNT: { userId: 'op', name: 'name of op' }, AGREEMENT: null });
    const { id } = created.data;
    const patch = (input: object) =>
      call<OverflowCapDto>('PATCH', `overflow-caps/${id}`, { reason: 'more', ...input });
    // Its own spending is part of the agreement's: only what is still open counts.
    await engine().db.supplyOverflowCap.updateMany({ data: { spentCost: 50n * USD } });
    expect(await patch({ cap: '100.5' })).toMatchObject({ code: 'OVERFLOW_CAP_ABOVE_AGREEMENT' });
    expect((await patch({ cap: '100' })).data).toMatchObject({
      cap: '100.000000000',
      spent: '50.000000000',
      room: '50.000000000',
    });
    await engine().db.supplyOverflowCap.updateMany({ data: { spentCost: 0n } });
  });

  it('are refused without an authorization, twice for a scope, and for an agreement', async () => {
    const [bundleOnly, closed] = [facts(), hybrid(null)].map((about) =>
      world.account({ overage: about }),
    );
    for (const id of [bundleOnly!, closed!])
      expect(await create(body(id, '1'))).toMatchObject({ code: 'OVERFLOW_NOT_AUTHORIZED' });
    expect(await create(body('nobody', '1'))).toMatchObject({ code: 'UNKNOWN_REFERENCE' });
    const account = world.account({ overage: hybrid(100n * USD) });
    for (const wrong of [
      { cap: '0' },
      { scope: 'AGREEMENT' },
      { validTo: at(0) },
      { validTo: undefined },
    ])
      expect((await create(body(account, '1', wrong))).status, JSON.stringify(wrong)).toBe(400);
    const results = await inParallel(6, () => create(body(account, '5')));
    expect(results.filter(({ status }) => status === 201)).toHaveLength(1);
    const codes = results.flatMap(({ code }) => code ?? []);
    expect(codes).toEqual(Array(5).fill('OVERFLOW_CAP_EXISTS'));
  });

  it('for a group count what all its agreements leave together', async () => {
    const group = uid('grp');
    for (const cap of [40n, 60n])
      world.account({ quotaGroupIds: [group], overage: hybrid(cap * USD) });
    // Bundle-only: brings nothing.
    world.account({ quotaGroupIds: [group], overage: facts({ overflowCap: 500n * USD }) });
    const scope = { scope: 'QUOTA_GROUP' };
    expect(await create(body(group, '101', scope))).toMatchObject({
      details: { left: '100.000000000' },
    });
    expect((await create(body(group, '100', scope))).status).toBe(201);
  });

  it('are lowered at once and never raised that way; what is used stays used', async () => {
    const { capacity, db } = engine();
    const account = world.account({ overage: hybrid(100n * USD) });
    await define(db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      renews: false,
      overflowMetered: true,
      anchorAt: START,
      windowSeconds: 30 * 86_400,
      allowance: 0n,
    });
    const { id } = (await create(body(account, '10'))).data;
    const price = 10_000n * USD; // of a million tokens: a cent each
    const overflow = {
      unitCosts: { input: price, cachedInput: price, cacheWrite: price, output: price },
      costRateId: 'rate',
    };
    const ask = () => capacity.reserve(request(account, { overflow }));
    const running = held(await ask()); // 100 tokens at most: a dollar
    const lower = (cap: string) =>
      call<OverflowCapDto>('POST', `overflow-caps/${id}/lower`, { cap, reason: 'less' });
    for (const cap of ['10', '11'])
      expect(await lower(cap)).toMatchObject({ status: 409, code: 'OVERFLOW_CAP_NOT_LOWER' });
    expect((await lower('1.99')).data).toMatchObject({ held: '1.000000000', room: '0.990000000' });
    expect(await ask()).toMatchObject({
      ok: false,
      reason: 'overflow_cap',
      limitedBy: { kind: 'overflow_cap', scope: 'ACCOUNT', scopeId: account },
    });
    expect((await lower('0')).data).toMatchObject({ cap: '0.000000000', room: '0.000000000' });
    expect(world.audits.at(-1)).toMatchObject({
      action: 'supply.overflow_cap_lowered',
      metadata: { cap: '0', previousCap: '1990000000' },
    });
    await capacity.release(running, 'test');
    expect(await ask()).toMatchObject({ reason: 'overflow_cap' });
    // Without the cap the agreement alone decides.
    const archived = await call<OverflowCapDto>('POST', `overflow-caps/${id}/archive`, {
      reason: 'not needed',
    });
    expect(archived.data.archivedAt).not.toBeNull();
    expect(await lower('0')).toMatchObject({ code: 'OVERFLOW_CAP_ARCHIVED' });
    await capacity.release(held(await ask()), 'test');
    // The counter of the agreement is not an operator's to change.
    const { caps, agreementCap } = await overage(account);
    expect(agreementCap).toBe('100.000000000');
    expect(caps).toMatchObject([{ scope: 'AGREEMENT', cap: '100.000000000' }]);
    for (const [method, path] of [
      ['PATCH', ''],
      ['POST', '/lower'],
      ['POST', '/archive'],
    ] as const)
      expect(
        await call(method, `overflow-caps/${caps[0]!.id}${path}`, {
          reason: 'try',
          ...(path === '/archive' ? {} : { cap: '1' }),
        }),
      ).toMatchObject({ status: 409, code: 'OVERFLOW_CAP_OF_AGREEMENT' });
  });

  it('are replaced when their period is over, and count from zero again', async () => {
    const account = world.account({ overage: hybrid(100n * USD) });
    const first = (await create(body(account, '10', { validTo: at(DAY) }))).data;
    expect(await create(body(account, '10'))).toMatchObject({
      code: 'OVERFLOW_CAP_EXISTS',
      details: { capId: first.id },
    });
    world.advance(DAY);
    const second = (await create(body(account, '20'))).data;
    expect(second).toMatchObject({ cap: '20.000000000', spent: '0.000000000' });
    const list = async (query: string) =>
      (await call<OverflowCapDto[]>('GET', `overflow-caps?scopeId=${account}${query}`)).data;
    expect((await list('')).map(({ id }) => id)).toEqual([second.id]);
    expect((await list('&includeArchived=true')).map(({ id }) => id)).toEqual([
      second.id,
      first.id,
    ]);
  });
});

describe('balance thresholds', () => {
  it('are a whole set, and an unchanged one keeps what was told already', async () => {
    const account = world.account();
    const set = (thresholds: object[]) =>
      call<BalanceThresholdDto[]>('PUT', `accounts/${account}/balance-thresholds`, { thresholds });
    const CNY = { currency: 'CNY', threshold: '50.5' };
    await set([CNY, { currency: 'USD', threshold: '10' }]);
    await engine().db.supplyBalanceThreshold.updateMany({ data: { alertedAt: START } });
    const { data } = await set([CNY, { currency: 'EUR', threshold: '1' }]);
    expect(data.map((line) => balanceThresholdSchema.parse(line))).toMatchObject([
      { ...CNY, alertedAt: START.toISOString() },
      { currency: 'EUR', alertedAt: null },
    ]);
    expect((await set([{ ...CNY, threshold: '60' }])).data).toMatchObject([{ alertedAt: null }]);
    for (const wrong of [
      [CNY, CNY],
      [{ currency: 'cny', threshold: '1' }],
      [{ ...CNY, threshold: '-1' }],
    ])
      expect((await set(wrong)).status).toBe(400);
    expect((await overage(account)).balanceThresholds).toHaveLength(1);
  });
});

it('is closed to everybody but operators', async () => {
  const admin = { ...operator, isPlatformOperator: false };
  for (const [method, url] of [
    ['GET', 'accounts/a/overage'],
    ['GET', 'accounts/a/overage/confirmations'],
    ['POST', 'accounts/a/overage/confirmations'],
    ['POST', 'accounts/a/overage/withdraw'],
    ['PUT', 'accounts/a/balance-thresholds'],
    ['GET', 'overflow-caps'],
    ['POST', 'overflow-caps'],
    ['PATCH', 'overflow-caps/a'],
    ['POST', 'overflow-caps/a/lower'],
    ['POST', 'overflow-caps/a/archive'],
  ] as const)
    expect((await call(method, url, method === 'GET' ? undefined : {}, admin)).status, url).toBe(
      403,
    );
});
