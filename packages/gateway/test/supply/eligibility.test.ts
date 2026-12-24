import type { ProviderAdapter, SupplyWorkspaceProfile } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createDemoAdapter,
  findProfile,
  guardedUnitCosts,
  marginRefusal,
  selectRoutes,
  supplyRejection,
} from '../../src/index.ts';
import type {
  RouteCandidate,
  SupplierConnection,
  SupplyCriteria,
  SupplyFacts,
} from '../../src/index.ts';
import { COSTS, route } from '../helpers.ts';
import { agreement, criteria, NOW, source, view, workspace, ZERO } from './fixtures.ts';
import type { ViewOptions } from './fixtures.ts';

const reasonOf = (
  options: ViewOptions = {},
  profile: Partial<SupplyWorkspaceProfile> = {},
  request: Partial<SupplyCriteria> = {},
) => {
  const candidate = source('a', options);
  const facts = view('a', options);
  return (
    supplyRejection(
      candidate.source,
      { workspace: workspace(profile), agreement: facts.agreement, view: facts },
      criteria(request),
    )?.reason ?? 'ok'
  );
};

describe('supply eligibility', () => {
  it('leaves metered supply without an agreement alone', () => {
    expect(supplyRejection(undefined, undefined, undefined)).toBeNull();
    expect(supplyRejection(undefined, undefined, criteria())).toBeNull();
  });

  it('never lets a capacity type through without its facts', () => {
    const { source: ref, supply } = source('a');
    expect(supplyRejection(ref, undefined, criteria())?.reason).toBe('agreement_inactive');
    expect(supplyRejection(ref, 'unavailable', criteria())?.reason).toBe('agreement_inactive');
    expect(supplyRejection(ref, supply, undefined)?.reason).toBe('agreement_inactive');
    expect(
      supplyRejection(
        ref,
        { workspace: workspace(), agreement: agreement(), view: null },
        criteria(),
      )?.reason,
    ).toBe('agreement_inactive');
  });

  it('asks for the approved address of a negotiated seller on every request', () => {
    const { source: ref, supply } = source('a');
    const facts = supply as SupplyFacts;
    const bundle = findProfile({ profileId: 'zai-api-bundle', profileVersion: 1 }, 'live')!;
    const negotiated = { ...bundle, channel: 'NEGOTIATED_CAPACITY' as const, regions: [] };
    const baseUrl = 'https://capacity.seller.test';
    const reason = (origins: string[] | undefined, more: Partial<SupplierConnection> = {}) =>
      supplyRejection(
        ref,
        {
          ...facts,
          agreement: agreement(origins && { approvedOrigins: origins }),
          connection: { profile: negotiated, region: null, baseUrl, mode: 'live', ...more },
        },
        criteria(),
      )?.reason ?? 'ok';
    expect(reason([baseUrl])).toBe('ok');
    expect(reason(undefined)).toBe('agreement_scope');
    expect(reason(['https://other.test'])).toBe('agreement_scope');
    expect(reason([baseUrl], { baseUrl: `${baseUrl}.evil.test` })).toBe('agreement_scope');
    // The same approved connection in demo mode, and a public seller there.
    expect(reason([baseUrl], { mode: 'demo' })).toBe('agreement_scope');
    const official = {
      profile: bundle,
      region: 'international',
      baseUrl: 'https://api.z.ai/api/paas/v4',
    };
    expect(reason(undefined, official)).toBe('ok');
    expect(reason(undefined, { ...official, mode: 'demo' })).toBe('agreement_scope');
  });

  it('gates metered supply that has an agreement attached', () => {
    const metered = {
      ...source('a').source!,
      accountId: null,
      supplyType: 'WHOLESALE_METERED' as const,
    };
    const gate = (status: 'APPROVED' | 'SUSPENDED') =>
      supplyRejection(
        metered,
        { workspace: workspace(), agreement: agreement({ status }), view: null },
        criteria(),
      );
    expect(gate('APPROVED')).toBeNull();
    expect(gate('SUSPENDED')).toEqual({ reason: 'agreement_inactive', clause: 'status' });
    expect(supplyRejection(metered, 'unavailable', criteria())?.reason).toBe('agreement_inactive');
  });

  it.each([
    ['ACTIVE', 'ok'],
    ['LIMITED', 'ok'],
    ['EXPIRING', 'ok'],
    ['DEGRADED', 'account_state'],
    ['READY', 'account_state'],
    ['PENDING_VERIFICATION', 'account_state'],
    ['QUOTA_EXHAUSTED', 'ok'], // the capacity engine decides
    ['AWAITING_RESET', 'account_state'],
    ['EXPIRED', 'account_state'],
    ['SUSPENDED', 'account_state'],
    ['ARCHIVED', 'account_state'],
  ] as const)('account state %s', (accountState, expected) => {
    expect(reasonOf({ accountState })).toBe(expected);
  });

  it('account switches and health', () => {
    expect(reasonOf({ accountState: 'DEGRADED', pool: { allowDegraded: true } })).toBe('ok');
    expect(reasonOf({ routingEnabled: false })).toBe('account_state');
    expect(reasonOf({ hasCredential: false })).toBe('account_state');
  });

  it('needs a current paid term', () => {
    expect(reasonOf({ termEndsAt: null })).toBe('expired');
    expect(reasonOf({ termEndsAt: NOW.toISOString() })).toBe('expired');
    expect(reasonOf({ termEndsAt: 'unreadable' })).toBe('expired');
    expect(reasonOf({ termEndsAt: new Date(NOW.getTime() + 1).toISOString() })).toBe('ok');
  });

  it('pool rules', () => {
    expect(reasonOf({ pool: { poolStatus: 'PAUSED' } })).toBe('pool_closed');
    expect(reasonOf({ pool: { memberEnabled: false } })).toBe('pool_closed');
    expect(reasonOf({ pool: { authorizedWorkspaceIds: ['ws_2'] } })).toBe('pool_workspace');
    expect(reasonOf({ pool: { authorizedWorkspaceIds: ['ws_1'] } })).toBe('ok');
    expect(reasonOf({ pool: { modelIds: ['other'] } })).toBe('capability');
    expect(reasonOf({ supportedModelIds: [] })).toBe('capability');
    expect(reasonOf({ supportedModelIds: ['synthetic-chat'] })).toBe('ok');
  });

  it('dedicated capacity never serves another workspace', () => {
    const refused = 'not_dedicated_to_workspace';
    const every = ['DEDICATED_ONLY', 'DEDICATED_WITH_SHARED_FALLBACK', 'SHARED_ONLY'] as const;
    for (const dedicatedMode of every) {
      expect(reasonOf({ dedicatedWorkspaceId: 'ws_2' }, { dedicatedMode })).toBe(refused);
      expect(reasonOf({ pool: { dedicatedWorkspaceId: 'ws_2' } }, { dedicatedMode })).toBe(refused);
      expect(
        reasonOf(
          { dedicatedWorkspaceId: 'ws_2', pool: { sharedOverflowAllowed: true } },
          { dedicatedMode },
        ),
      ).toBe(refused);
      // Bought for one workspace but assigned to nobody.
      expect(reasonOf({ supplyType: 'DEDICATED_CAPACITY' }, { dedicatedMode })).toBe(refused);
    }
    const overflow = { pool: { dedicatedWorkspaceId: 'ws_2', sharedOverflowAllowed: true } };
    expect(reasonOf(overflow)).toBe('ok');
    expect(reasonOf({ ...overflow, supplyType: 'DEDICATED_CAPACITY' })).toBe('ok');
  });

  it('follows the dedicated mode of the workspace', () => {
    const own = { dedicatedWorkspaceId: 'ws_1' };
    const refused = 'not_dedicated_to_workspace';
    expect(reasonOf(own, { dedicatedMode: 'DEDICATED_ONLY' })).toBe('ok');
    expect(reasonOf({}, { dedicatedMode: 'DEDICATED_ONLY' })).toBe(refused);
    expect(reasonOf(own, { dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' })).toBe('ok');
    expect(reasonOf({}, { dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' })).toBe('ok');
    expect(reasonOf(own, { dedicatedMode: 'SHARED_ONLY' })).toBe(refused);
    expect(supplyRejection(undefined, undefined, criteria({ dedicatedOnly: true }))?.reason).toBe(
      refused,
    );
  });
});

describe('selection of capacity sources', () => {
  const adapters = new Map([['demo', createDemoAdapter() as ProviderAdapter]] as const);
  const select = (routes: RouteCandidate[], max: typeof COSTS | null = COSTS) =>
    selectRoutes(routes, {
      adapters,
      required: [],
      maxLandedUnitCosts: max,
      supply: criteria(),
    });

  it('names account, pool and clause of a refusal', () => {
    const { rejected } = select([
      source('a', { agreement: agreement({ apiDistributionAllowed: false }) }),
    ]);
    expect(rejected).toEqual([
      {
        routeId: 'r',
        accountId: 'a',
        poolId: 'pool_1',
        reason: 'agreement_scope',
        clause: 'api_distribution',
      },
    ]);
  });

  it('guards the margin at the metered rate when a request may go beyond the bundle', () => {
    const at = (output: bigint, fees = 0n) =>
      source(
        'a',
        {},
        {
          planningUnitCosts: ZERO,
          landedUnitCosts: { ...ZERO, output: fees },
          overflow: { unitCosts: { ...ZERO, output }, costRateId: 'card' },
        },
      );
    expect(select([at(COSTS.output)]).eligible).toHaveLength(1);
    expect(select([at(COSTS.output + 1n)]).rejected).toMatchObject([{ reason: 'margin' }]);
    // A lower metered rate hides nothing of the cost inside the bundle.
    expect(select([at(0n, COSTS.output + 1n)]).rejected).toMatchObject([{ reason: 'margin' }]);
    // The expected cost, which ranks the sources, stays the planning rate.
    expect(guardedUnitCosts(at(COSTS.output))?.output).toBe(0n);
  });

  it('explains a margin refusal with both rates', () => {
    const rates = (planning: bigint, metered: bigint | null) =>
      source(
        'a',
        {},
        {
          planningUnitCosts: { ...ZERO, output: planning },
          landedUnitCosts: { ...ZERO, output: 1n },
          ...(metered === null
            ? {}
            : { overflow: { unitCosts: { ...ZERO, output: metered }, costRateId: 'card' } }),
        },
      );
    const max = { ...ZERO, output: 10n };
    expect(marginRefusal(rates(9n, 10n), max)).toBeNull();
    expect(marginRefusal(rates(4n, 11n), max)).toEqual({
      basis: 'METERED_OVERFLOW',
      unit: 'output',
      planningRate: 5n,
      meteredRate: 11n,
      limit: 10n,
    });
    expect(marginRefusal(rates(10n, 99n), max)).toMatchObject({
      basis: 'BUNDLE',
      meteredRate: 99n,
    });
    expect(marginRefusal(rates(10n, null), max)).toMatchObject({
      basis: 'BUNDLE',
      meteredRate: null,
    });
    expect(marginRefusal(route('m'), ZERO)).toMatchObject({ basis: 'PAY_AS_YOU_GO' });
  });

  it('guards the margin on planning rate plus incremental fees', () => {
    const planning = { ...COSTS, output: COSTS.output - 1n };
    const at = (output: bigint) =>
      source('a', {}, { planningUnitCosts: planning, landedUnitCosts: { ...ZERO, output } });
    expect(select([at(1n)]).eligible).toHaveLength(1);
    expect(select([at(2n)]).rejected[0]?.reason).toBe('margin');
  });

  it('refuses an unknown planning rate even when no guard applies', () => {
    const unknown = source('a', {}, { planningUnitCosts: null, landedUnitCosts: null });
    expect(select([unknown]).rejected[0]?.reason).toBe('cost_unknown');
    expect(select([unknown], null).rejected[0]?.reason).toBe('cost_unknown');
    expect(select([route('metered', { landedUnitCosts: null })], null).eligible).toHaveLength(1);
  });
});
