// The profile-driven adapter against the local synthetic seller of prepaid bundles, and what it
// refuses before any call.
import type { SupplierProfile, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startSyntheticSupplier,
  syntheticControl,
} from '../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import {
  allowsBaseUrl,
  createContractedSupplierAdapter,
  findProfile,
  ignoredByRoute,
  UpstreamError,
} from '../../src/index.ts';
import { KIMI_PROFILES } from '../../src/supply/profiles/kimi.ts';
import { drain, request, textOf } from '../helpers.ts';
import { startMockUpstream } from '../mock-upstream.ts';
import type { MockUpstream } from '../mock-upstream.ts';

const TOKEN = 'unit-test-control-token';
const FIXTURE = findProfile(
  { profileId: 'synthetic-contracted-bundle', profileVersion: 1 },
  'demo',
)!;
let supplier: Awaited<ReturnType<typeof startSyntheticSupplier>>;
let control: ReturnType<typeof syntheticControl>;
let mock: MockUpstream;
const adapter = createContractedSupplierAdapter({ mode: 'demo' });

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
  control = syntheticControl(supplier.url, TOKEN);
  mock = await startMockUpstream();
});
afterAll(async () => {
  await supplier.close();
  await mock.close();
});
beforeEach(() => control.reset());

const context = (apiKey: string, more: Partial<UpstreamContext> = {}): UpstreamContext => ({
  providerId: 'p',
  routeId: 'r',
  baseUrl: `${supplier.url}/contracted/v1`,
  upstreamModel: 'synthetic-bundle-chat',
  credentials: { apiKey },
  options: { profileId: FIXTURE.id, profileVersion: 1, region: 'local' },
  timeoutMs: 5_000,
  requestId: 'req',
  ...more,
});
type Accounts = Parameters<typeof control.contracted.accounts>[0];
const tokens = (amount: number) => ({ unit: 'TOKENS_TOTAL' as const, amount });
const keysOf = async (spec: Accounts): Promise<string[]> =>
  (await control.contracted.accounts(spec)).map(({ apiKey }) => apiKey);
const oneKey = async (more: object = {}): Promise<string> =>
  (await keysOf({ accounts: [{ id: 'a1', bundle: tokens(10_000), ...more }] } as Accounts))[0]!;
const failureOf = async (ctx: UpstreamContext, from = adapter): Promise<UpstreamError> => {
  const last = (await drain(from.chat(request(), ctx))).at(-1);
  if (last?.type !== 'error') throw new Error('expected an error');
  return last.error as UpstreamError;
};

describe('contracted supplier adapter', () => {
  it('streams with the usage that the seller counted', async () => {
    const events = await drain(adapter.chat(request(), context(await oneKey())));
    expect(textOf(events).length).toBeGreaterThan(0);
    const usage = events.find((event) => event.type === 'usage')?.usage;
    const { accounts } = await control.contracted.state();
    expect(usage!.inputTokens + usage!.outputTokens).toBe(Number(accounts[0]!.bundle.used));
    expect(usage!.source).toBe('provider');
  });

  it('reports the bundle, the balance and the account without using anything', async () => {
    const ctx = context(
      await oneKey({
        balance: [{ currency: 'CNY', total: '12.50', granted: '2.50', toppedUp: '10.00' }],
      }),
    );
    expect(await adapter.checkConnection(ctx)).toMatchObject({ ok: true, status: 'VERIFIED' });
    expect(await adapter.quotaSnapshot(ctx)).toMatchObject({
      supported: true,
      value: {
        windows: [
          { key: 'bundle', unit: 'TOKENS_TOTAL', allowance: 10_000n, consumed: 0n, resetsAt: null },
        ],
      },
    });
    expect(await adapter.balanceSnapshot(ctx)).toMatchObject({
      supported: true,
      value: {
        balances: [{ currency: 'CNY', total: '12.50', granted: '2.50', toppedUp: '10.00' }],
      },
    });
    expect(await adapter.healthCheck(ctx)).toMatchObject({ ok: true, detail: 'VERIFIED' });
    const { accounts } = await control.contracted.state();
    expect(accounts[0]).toMatchObject({ accepted: 0 });
  });

  it('says that a report is switched off instead of failing', async () => {
    const ctx = context(await oneKey({ usageReport: false, balance: null }));
    expect(await adapter.quotaSnapshot(ctx)).toEqual({
      supported: false,
      reason: 'usage_report_unavailable',
    });
    expect(await adapter.balanceSnapshot(ctx)).toEqual({
      supported: false,
      reason: 'balance_unavailable',
    });
  });

  it('tells an empty bundle from an exhausted shared cap', async () => {
    const own = await failureOf(context(await oneKey({ bundle: tokens(0) })));
    expect(own).toMatchObject({
      failureClass: 'QUOTA_EXHAUSTED',
      quotaSignal: { scope: 'account', key: 'bundle', resetsAt: null },
    });
    const [member] = await keysOf({
      groups: [{ id: 'g1', cap: tokens(0) }],
      accounts: [{ id: 'm1', bundle: tokens(1_000), groupId: 'g1' }],
    } as Accounts);
    const shared = await failureOf(context(member!));
    expect(shared).toMatchObject({
      failureClass: 'QUOTA_EXHAUSTED',
      attemptResult: 'rate_limited',
      quotaSignal: { scope: 'group', key: 'group-bundle' },
    });
  });

  it('tells the results of a connection check apart', async () => {
    const ctx = context(await oneKey());
    const statusOf = async (fault: object, from = ctx) => {
      await control.contracted.faults({ accountId: 'a1', ...fault });
      const { status, ok } = await adapter.checkConnection(from);
      expect(ok).toBe(false);
      return status;
    };
    expect(await statusOf({}, context('synk_a1_wrong'))).toBe('INVALID_SECRET');
    expect(await statusOf({ rateLimit: { resetSeconds: 30 } })).toBe('RATE_LIMITED');
    expect(await statusOf({ serverError: 503 })).toBe('UNKNOWN_UPSTREAM_RESULT');
    expect(await statusOf({ malformedBody: true })).toBe('UNKNOWN_UPSTREAM_RESULT');
    expect(await statusOf({ timeout: true }, { ...ctx, timeoutMs: 100 })).toBe(
      'UNKNOWN_UPSTREAM_RESULT',
    );
    expect(await statusOf({ policyRestriction: true })).toBe('ACCOUNT_RESTRICTED');
    expect(await adapter.checkConnection(ctx)).toMatchObject({
      failureClass: 'POLICY_RESTRICTION',
    });
    expect(await failureOf(ctx)).toMatchObject({ failureClass: 'POLICY_RESTRICTION' });
    await control.contracted.faults({ accountId: 'a1' });
    await control.contracted.expire('a1');
    expect(await statusOf({})).toBe('TERM_EXPIRED');
    expect(await failureOf(ctx)).toMatchObject({ failureClass: 'SUBSCRIPTION_EXPIRED' });
  });

  it('classifies failures of a request and never repeats the key', async () => {
    const key = await oneKey();
    const during = async (fault: object, timeoutMs = 5_000) => {
      await control.contracted.faults({ accountId: 'a1', ...fault });
      return failureOf(context(key, { timeoutMs }));
    };
    const limited = await during({ rateLimit: { resetSeconds: 30 } });
    expect(limited).toMatchObject({
      failureClass: 'CAPACITY_UNAVAILABLE',
      attemptResult: 'rate_limited',
    });
    expect(limited.details.retryAfterSeconds).toBeGreaterThan(0);
    expect((await during({ timeout: true }, 200)).code).toBe('upstream_timeout');
    expect((await during({ malformedBody: true })).code).toBe('upstream_error');
    expect((await during({ streamCut: { afterTokens: 1 } })).code).toBe('upstream_error');
    await control.contracted.faults({ accountId: 'a1' });
    const wrong = await failureOf(context(`${key}x`));
    expect(wrong.failureClass).toBe('AUTHENTICATION');
    expect(JSON.stringify([wrong.message, wrong.detail, wrong.details])).not.toContain(key);
  });
});

describe('refused before any call', () => {
  const at = (profile: SupplierProfile): SupplierProfile => ({
    ...profile,
    regions: [{ id: 'mock', label: 'mock', baseUrls: [mock.baseUrl] }],
  });
  const row = (profile: SupplierProfile, apiKey = 'fake-key-not-a-secret') =>
    context(apiKey, {
      baseUrl: mock.baseUrl,
      options: { profileId: profile.id, profileVersion: profile.version, region: 'mock' },
    });
  const refusedBy = async (profile: SupplierProfile, ctx: UpstreamContext, status: string) => {
    const own = createContractedSupplierAdapter({ mode: 'demo', profiles: [profile] });
    const before = mock.requests.length;
    expect(await failureOf(ctx, own)).toMatchObject({
      code: 'provider_not_configured',
      reachedProvider: false,
    });
    expect(await own.checkConnection(ctx)).toMatchObject({ ok: false, status });
    await expect(own.quotaSnapshot(ctx)).rejects.toThrow();
    await expect(own.balanceSnapshot(ctx)).rejects.toThrow();
    expect(mock.requests).toHaveLength(before);
  };

  it('an interactive product', async () => {
    for (const { id } of [
      { id: 'kimi-code' },
      { id: 'zai-coding-plan' },
      { id: 'alibaba-token-plan' },
    ]) {
      const profile = at(findProfile({ profileId: id, profileVersion: 1 }, 'demo')!);
      await refusedBy(profile, row(profile), 'PRODUCT_NOT_PERMITTED');
    }
  });

  it('a key of an interactive plan', async () => {
    const profile = at(KIMI_PROFILES.find(({ id }) => id === 'moonshot-api')!);
    await refusedBy(profile, row(profile, 'sk-kimi-fake'), 'PRODUCT_NOT_PERMITTED');
  });

  it('an address the profile does not name, an unknown profile, a missing key', async () => {
    const profile = at(FIXTURE);
    await refusedBy(
      FIXTURE,
      { ...row(FIXTURE), baseUrl: 'https://other.test/contracted/v1' },
      'NOT_CONFIGURED',
    );
    await refusedBy(profile, { ...row(profile), options: {} }, 'NOT_CONFIGURED');
    // Not even an operator's option switches the key off.
    const ctx = row(profile);
    const keyless = { ...ctx, credentials: {}, options: { ...ctx.options, requiresApiKey: false } };
    await refusedBy({ ...profile, channel: 'OFFICIAL_API' }, keyless, 'NOT_CONFIGURED');
  });

  it('an account query that the profile does not call free', async () => {
    const withFree = (free: boolean): SupplierProfile => {
      const { connectionCheck, quota, balance, identity } = FIXTURE;
      return at({
        ...FIXTURE,
        connectionCheck: { ...connectionCheck!, free },
        quota: { ...quota!, free },
        balance: { ...balance!, free },
        identity: { ...identity!, free },
      });
    };
    const ask = async (profile: SupplierProfile) => {
      const own = createContractedSupplierAdapter({ mode: 'demo', profiles: [profile] });
      const ctx = row(profile);
      const before = mock.requests.length;
      const answers = await Promise.allSettled([
        own.checkConnection(ctx),
        own.quotaSnapshot(ctx),
        own.balanceSnapshot(ctx),
        own.healthCheck(ctx),
        own.validateConnection!(ctx),
      ]);
      const sent = mock.requests.length - before;
      return { answers, sent, offered: own.capabilitiesFor!(ctx) };
    };
    // The same questions do reach the seller when they are free.
    expect((await ask(withFree(true))).sent).toBe(5);

    const { answers, sent, offered } = await ask(withFree(false));
    expect(sent).toBe(0);
    expect(answers.slice(0, 3)).toMatchObject([
      { value: { ok: false, status: 'VERIFICATION_PENDING' } },
      { value: { supported: false, reason: 'not_free' } },
      { value: { supported: false, reason: 'not_free' } },
    ]);
    expect(offered).toMatchObject({
      quotaReport: false,
      balanceReport: false,
      accountInfo: false,
      nonBillableHealthCheck: false,
    });
  });
});

describe('a real seller in demo mode', () => {
  const real = (profileId: string, region: string, baseUrl: string) =>
    context('fake-key-not-a-secret', {
      baseUrl,
      options: { profileId, profileVersion: 1, region },
    });
  // Every new connection asks it for the address, so no vendor is reached even if the rule breaks.
  const lookup = vi.fn(() => Promise.reject(new Error('looked up')));
  const demo = createContractedSupplierAdapter({ mode: 'demo', lookup });

  it('would be seen by this test', async () => {
    const foreign = { ...context('k'), baseUrl: 'http://localhost:4119' };
    const profile = {
      ...FIXTURE,
      regions: [{ id: 'local', label: '', baseUrls: [foreign.baseUrl] }],
    };
    const own = createContractedSupplierAdapter({ mode: 'demo', lookup, profiles: [profile] });
    await failureOf(foreign, own);
    expect(lookup).toHaveBeenCalled();
    lookup.mockClear();
  });

  it.each([
    ['zai-api-bundle', 'international', 'https://api.z.ai/api/paas/v4'],
    ['deepseek-api', 'global', 'https://api.deepseek.com'],
  ])('is never called: %s', async (id, region, baseUrl) => {
    const profile = findProfile({ profileId: id, profileVersion: 1 }, 'demo')!;
    expect(allowsBaseUrl(profile, region, baseUrl)).toBe(true);
    const ctx = real(id, region, baseUrl);
    expect(await failureOf(ctx, demo)).toMatchObject({
      code: 'provider_not_configured',
      reachedProvider: false,
      detail: 'demo mode does not call real suppliers',
    });
    // Unknown, not down.
    const check = await demo.checkConnection(ctx);
    expect(check).toMatchObject({ ok: false, status: 'VERIFICATION_PENDING' });
    expect(check.failureClass).toBeUndefined();
    expect((await demo.healthCheck(ctx)).detail).toBe('VERIFICATION_PENDING');
    expect((await demo.quotaSnapshot(ctx)).supported).toBe(false);
    expect((await demo.balanceSnapshot(ctx)).supported).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });
});

it('reports the parameters that a contracted seller does not get', () => {
  const { options } = context('k');
  const route = { providerKind: 'contracted_supplier' as const, options };
  expect(ignoredByRoute(request('Hi', { seed: 1, temperature: 1 }), route)).toEqual(['seed']);
});
