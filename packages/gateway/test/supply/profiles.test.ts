import type { SupplierProfile } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import {
  allowsBaseUrl,
  connectionOf,
  connectionRefused,
  createContractedSupplierAdapter,
  findProfile,
  hostLabelsOf,
  isInteractivePlanKey,
  profileRefOf,
  resolveBaseUrl,
  supplierProfiles,
  validateProfile,
} from '../../src/index.ts';

const profile = (id: string): SupplierProfile => {
  const found = findProfile({ profileId: id, profileVersion: 1 }, 'demo');
  if (!found) throw new Error(`no profile ${id}`);
  return found;
};
const bundle = profile('zai-api-bundle');
const qwen = profile('alibaba-model-studio-api');
const fixture = profile('synthetic-contracted-bundle');
const negotiated: SupplierProfile = {
  ...bundle,
  id: 'seller-glm',
  channel: 'NEGOTIATED_CAPACITY',
  regions: [],
};

describe('profile registry', () => {
  it.each(supplierProfiles('demo').map((p) => [`${p.id}@${p.version}`, p] as const))(
    '%s keeps every rule',
    (_, p) => expect(validateProfile(p)).toEqual([]),
  );

  it('names a profile version once', () => {
    const names = supplierProfiles('demo').map((p) => `${p.id}@${p.version}`);
    expect(new Set(names).size).toBe(names.length);
  });

  it('has no fixture in live mode, not even by its name', async () => {
    expect(supplierProfiles('live').filter((p) => p.channel === 'SYNTHETIC')).toEqual([]);
    expect(findProfile({ profileId: fixture.id, profileVersion: 1 }, 'live')).toBeNull();
    // Handed in by mistake it does not exist either.
    const adapter = createContractedSupplierAdapter({ mode: 'live', profiles: [fixture] });
    const check = await adapter.checkConnection({
      providerId: 'p',
      routeId: 'r',
      baseUrl: 'http://127.0.0.1:4500/contracted/v1',
      upstreamModel: '',
      credentials: { apiKey: 'k' },
      options: { profileId: fixture.id, profileVersion: 1, region: 'local' },
      timeoutMs: 100,
      requestId: 'req',
    });
    expect(check).toMatchObject({ ok: false, status: 'NOT_CONFIGURED' });
  });

  it('knows a profile by its id and version only', () => {
    expect(findProfile({ profileId: bundle.id, profileVersion: 2 }, 'demo')).toBeNull();
    expect(profileRefOf({ profileId: 'x', profileVersion: '1' })).toBeNull();
    expect(profileRefOf({ profileId: 'x', profileVersion: 1 })).toEqual({
      profileId: 'x',
      profileVersion: 1,
      region: null,
    });
  });

  it.each<[string, Partial<SupplierProfile>, string]>([
    [
      'plain http',
      { regions: [{ id: 'a', label: 'a', baseUrls: ['http://x.test/v1'] }] },
      'address',
    ],
    [
      'a user in the address',
      { regions: [{ id: 'a', label: 'a', baseUrls: ['https://u@x.test'] }] },
      'address',
    ],
    [
      'a template in the path',
      { regions: [{ id: 'a', label: 'a', baseUrls: ['https://x.test/{y}'] }] },
      'address',
    ],
    [
      'this computer',
      { regions: [{ id: 'a', label: 'a', baseUrls: ['https://127.0.0.1/v1'] }] },
      'address',
    ],
    ['a way upwards', { chatPath: '/../admin' }, 'chatPath'],
    ['a query', { chatPath: '/chat?x=1' }, 'chatPath'],
    ['a fact without a source', { sources: [] }, 'no source'],
    ['modes of an interactive product', { commercialUse: 'INTERACTIVE_ONLY' }, 'commercial modes'],
    [
      'a rule for everything',
      {
        errors: {
          parser: 'zai_error',
          rules: [{ failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET' }],
        },
      },
      'error rule',
    ],
  ])('refuses %s', (_, change, problem) => {
    expect(validateProfile({ ...bundle, ...change }).join()).toContain(problem);
  });
});

describe('base address', () => {
  const [region] = qwen.regions;
  const host = `${region!.id}.maas.aliyuncs.com/compatible-mode/v1`;

  it('fills the documented parts with one host label each', () => {
    expect(hostLabelsOf(region!.baseUrls[0]!)).toEqual(['WorkspaceId']);
    expect(resolveBaseUrl(qwen, region!.id, { WorkspaceId: 'ws-1' })).toEqual({
      ok: true,
      baseUrl: `https://ws-1.${host}`,
    });
    for (const label of ['evil.test/', 'a.b', 'a@b', '-a', '', 'A', 'a'.repeat(64), 'x#'])
      expect(resolveBaseUrl(qwen, region!.id, { WorkspaceId: label })).toMatchObject({
        ok: false,
        reason: 'invalid_host_label',
      });
    expect(resolveBaseUrl(qwen, region!.id, { Other: 'a' })).toMatchObject({ ok: false });
    expect(resolveBaseUrl(qwen, 'mars')).toEqual({ ok: false, reason: 'unknown_region' });
    expect(resolveBaseUrl(negotiated, null)).toEqual({ ok: false, reason: 'address_on_agreement' });
  });

  it('accepts a stored address only when it is one of the region', () => {
    expect(allowsBaseUrl(qwen, region!.id, `https://ws-1.${host}`)).toBe(true);
    for (const address of [
      `https://ws-1.evil.test/${host}`,
      `https://a.b.${host}`,
      `http://ws-1.${host}`,
      `https://ws-1.${host}/x`,
      `https://ws-1.${host}?x=1`,
      `https://ws-1.${host.replaceAll('.', '-')}`,
      'not an address',
    ])
      expect(allowsBaseUrl(qwen, region!.id, address), address).toBe(false);
    // An address of another region of the same seller.
    expect(allowsBaseUrl(qwen, qwen.regions[1]!.id, `https://ws-1.${host}`)).toBe(false);
    expect(allowsBaseUrl(bundle, 'international', 'https://api.z.ai/api/coding/paas/v4')).toBe(
      false,
    );
  });

  it('keeps the fixture on this computer', () => {
    const at = (origin: string) => resolveBaseUrl(fixture, 'local', {}, origin);
    expect(at('http://127.0.0.1:4999')).toEqual({
      ok: true,
      baseUrl: 'http://127.0.0.1:4999/contracted/v1',
    });
    expect(at('http://10.0.0.1:4500')).toEqual({ ok: false, reason: 'fixture_not_local' });
    expect(allowsBaseUrl(fixture, 'local', 'http://10.0.0.1:4500/contracted/v1')).toBe(false);
  });
});

describe('connection rule', () => {
  const refused = (
    p: SupplierProfile | null,
    baseUrl: string,
    agreement: Parameters<typeof connectionRefused>[1],
    region: string | null = null,
  ) => connectionRefused({ profile: p, region, baseUrl }, agreement);
  const approved = {
    status: 'APPROVED',
    approvedOrigins: ['https://capacity.seller.test'],
  } as const;
  const agreement = { ...approved, approvedOrigins: [...approved.approvedOrigins] };

  it('calls a negotiated seller only at an address of the approved agreement', () => {
    const address = 'https://capacity.seller.test';
    expect(refused(negotiated, address, agreement)).toBe(false);
    expect(refused(negotiated, address, { ...agreement, status: 'SUSPENDED' })).toBe(true);
    expect(refused(negotiated, address, { status: 'APPROVED' })).toBe(true);
    expect(refused(negotiated, address, null)).toBe(true);
    expect(refused(negotiated, `${address}/other`, agreement)).toBe(true);
    expect(refused(negotiated, 'https://seller.test', agreement)).toBe(true);
    expect(refused(negotiated, 'http://capacity.seller.test', agreement)).toBe(true);
  });

  it('limits the built-in independent seller preset to approved public DNS origins', async () => {
    const p = profile('contracted-chat-v1');
    const baseUrl = 'https://capacity.seller.test';
    expect(p.commercialModes).toEqual(['FIXED', 'BUNDLE', 'HYBRID']);
    expect(refused(p, baseUrl, agreement)).toBe(false);
    expect(refused(p, baseUrl, { ...agreement, approvedOrigins: [] })).toBe(true);
    expect(refused(p, baseUrl, { ...agreement, status: 'SUSPENDED' })).toBe(true);
    expect(allowsBaseUrl(p, 'local', baseUrl)).toBe(false);
    for (const address of [
      'http://capacity.seller.test',
      'https://localhost',
      'https://a.localhost',
      'https://10.1.2.3',
      'https://[::1]',
      'https://api.internal',
      'https://api.deepseek.com',
      'https://api.moonshot.cn',
      'https://open.bigmodel.cn',
      'https://api.z.ai',
      'https://account@capacity.seller.test',
      baseUrl + '/v1',
      baseUrl + '?data=1',
    ])
      expect(allowsBaseUrl(p, null, address), address).toBe(false);
    const adapter = createContractedSupplierAdapter({ mode: 'live' });
    const ctx = {
      providerId: 'p',
      routeId: 'r',
      baseUrl,
      upstreamModel: 'vendor-model-1',
      credentials: { apiKey: 'fixture-key' },
      options: { profileId: p.id, profileVersion: p.version, region: null },
      timeoutMs: 100,
      requestId: 'req',
    };
    expect(adapter.capabilitiesFor(ctx)).toMatchObject({
      streaming: true,
      quotaReport: false,
      balanceReport: false,
      nonBillableHealthCheck: false,
    });
    expect(await adapter.checkConnection(ctx)).toMatchObject({
      ok: false,
      status: 'VERIFICATION_PENDING',
    });
    for (const apiKey of ['sk-sp-fake', 'sk-kimi-fake']) {
      const check = await adapter.checkConnection({ ...ctx, credentials: { apiKey } });
      expect(check.ok).toBe(false);
      expect(check.status).not.toBe('VERIFICATION_PENDING');
    }
  });

  it('never calls an interactive product or an unknown profile', () => {
    const coding = profile('zai-coding-plan');
    expect(refused(coding, coding.regions[0]!.baseUrls[0]!, agreement, 'international')).toBe(true);
    expect(refused(null, 'https://api.z.ai/api/paas/v4', agreement)).toBe(true);
    const row = {
      baseUrl: 'http://127.0.0.1:4500/contracted/v1',
      options: { profileId: fixture.id, profileVersion: 1, region: 'local' },
    };
    expect(connectionRefused(connectionOf(row, 'demo'), agreement)).toBe(false);
    expect(connectionRefused(connectionOf(row, 'live'), agreement)).toBe(true);
  });

  it('recognises documented keys of interactive plans on the metered path', () => {
    const at = (kind: string, baseUrl = 'https://gateway.example.test/v1') => ({ kind, baseUrl });
    expect(isInteractivePlanKey(at('moonshot'), 'sk-kimi-fake')).toBe(true);
    expect(isInteractivePlanKey(at('qwen'), 'sk-sp-fake')).toBe(true);
    expect(isInteractivePlanKey(at('qwen'), 'sk-kimi-fake')).toBe(false);
    expect(isInteractivePlanKey(at('zai'), 'anything')).toBe(false);
  });
});
