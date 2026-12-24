import { describe, expect, it } from 'vitest';
import type { HybridPolicy } from '@muxai/contracts';
import {
  constraintRejection,
  NO_FACTS,
  orderHybrid,
  supplyRejection,
  type HybridOptions,
  type HybridSource,
  type MemberFacts,
} from '../../src/index.ts';
import { route } from '../helpers.ts';
import { agreement, criteria, source } from './fixtures.ts';

const capacity = (id: string, facts: Partial<MemberFacts> = {}): HybridSource => ({
  route: source(id),
  facts: { ...NO_FACTS, ...facts },
});
const metered = (id: string, facts: Partial<MemberFacts> = {}): HybridSource => ({
  route: route(id),
  facts: { ...NO_FACTS, ...facts },
});
const name = ({ route: r }: HybridSource) => r.source?.accountId ?? r.routeId;
const order = (
  policy: HybridPolicy,
  sources: [HybridSource[], HybridSource[]],
  options: Partial<HybridOptions> = {},
) => orderHybrid(policy, sources[0], sources[1], { now: 0, ...options }).map(name);

describe('hybrid policies', () => {
  const both: [HybridSource[], HybridSource[]] = [
    [capacity('s1', { cost: 5n, samples: 50, failures: 10 }), capacity('s2', { cost: 90n })],
    [metered('m1', { cost: 20n, samples: 50 }), metered('m2', { cost: 5n, failures: 1 })],
  ];

  it.each([
    ['SUBSCRIPTION_PREFERRED', ['s1', 's2', 'm1', 'm2']],
    ['API_PREFERRED', ['m1', 'm2', 's1', 's2']],
    // Equal costs keep capacity in front.
    ['LOWEST_PREDICTED_COST', ['s1', 'm2', 'm1', 's2']],
    ['HIGHEST_RELIABILITY', ['s2', 'm1', 's1', 'm2']],
    ['DEDICATED_ONLY', []],
  ] as const)('%s', (policy, expected) => {
    expect(order(policy, both)).toEqual(expected);
  });

  it('uses only the preferred type when fallback is off', () => {
    expect(order('SUBSCRIPTION_PREFERRED', both, { allowFallback: false })).toEqual(['s1', 's2']);
    expect(order('API_PREFERRED', both, { allowFallback: false })).toEqual(['m1', 'm2']);
  });

  it('BALANCED keeps the order of near-equal sources and moves clearly better ones up', () => {
    const facts = { utilizationBps: 0, cost: 100n, samples: 100, latencyMs: 100, termEndsAt: 1 };
    const near: [HybridSource[], HybridSource[]] = [
      [capacity('s1', { ...facts, utilizationBps: 300 })],
      [metered('m1', facts)],
    ];
    expect(order('BALANCED', near)).toEqual(['s1', 'm1']);
    const far: [HybridSource[], HybridSource[]] = [
      [capacity('s1', { ...facts, utilizationBps: 9_900, failures: 60 })],
      [metered('m1', facts)],
    ];
    expect(order('BALANCED', far)).toEqual(['m1', 's1']);
  });

  it.each(['LOWEST_PREDICTED_COST', 'HIGHEST_RELIABILITY', 'BALANCED'] as const)(
    '%s does not move a standby source ahead',
    (policy) => {
      const facts = { cost: 0n, samples: 1_000, utilizationBps: 0, latencyMs: 1 };
      const standby = { ...capacity('s0', facts), standby: true };
      const dear = capacity('s1', { cost: 50n, utilizationBps: 5_000, latencyMs: 90 });
      const sources: [HybridSource[], HybridSource[]] = [
        [dear, standby],
        [metered('m1', { cost: 60n, failures: 3, latencyMs: 90 })],
      ];
      expect(order(policy, sources).at(-1)).toBe('s0');
    },
  );

  it('keeps the workspace’s own capacity in front of cheaper shared supply', () => {
    const own = capacity('own', { cost: 99n, dedicated: true });
    const cheap = metered('m', { cost: 1n });
    const run = (dedicatedFirst: boolean) =>
      order('LOWEST_PREDICTED_COST', [[own], [cheap]], { dedicatedFirst });
    expect(run(true)).toEqual(['own', 'm']);
    expect(run(false)).toEqual(['m', 'own']);
    expect(order('DEDICATED_ONLY', [[own, capacity('s')], [cheap]])).toEqual(['own']);
  });
});

describe('constraints', () => {
  const prices = { input: 100n, cachedInput: 10n, cacheWrite: 120n, output: 400n };

  it('keeps the minimum margin on every unit, or refuses an unknown cost', () => {
    // Planning rate 50 / 5 / 60 / 200: exactly half of the price.
    expect(constraintRejection(capacity('a'), { minMarginBps: 5_000 }, prices)).toBeNull();
    expect(constraintRejection(capacity('a'), { minMarginBps: 5_001 }, prices)).toBe('margin');
    expect(constraintRejection(capacity('a'), { minMarginBps: 5_001 }, null)).toBeNull();
    // Twice the planning rate beyond the bundle: nothing of the price would remain.
    const overflow = { unitCosts: prices, costRateId: 'card' };
    const hybrid = { route: source('a', {}, { overflow }), facts: NO_FACTS };
    expect(constraintRejection(hybrid, { minMarginBps: 1 }, prices)).toBe('margin');
    const unknown = { route: source('a', {}, { planningUnitCosts: null }), facts: NO_FACTS };
    expect(constraintRejection(unknown, { minMarginBps: 1 }, prices)).toBe('cost_unknown');
  });

  it('judges the error rate only from enough attempts', () => {
    const check = (samples: number, failures: number) =>
      constraintRejection(capacity('a', { samples, failures }), { maxErrorRatePct: 20 }, null);
    expect(check(9, 9)).toBeNull();
    expect(check(10, 2)).toBeNull();
    expect(check(10, 3)).toBe('unhealthy');
  });

  it('refuses a slow source, and one that would touch the reserve', () => {
    expect(
      constraintRejection(capacity('a', { latencyMs: 101 }), { maxLatencyMs: 100 }, null),
    ).toBe('unhealthy');
    expect(constraintRejection(capacity('a'), { maxLatencyMs: 100 }, null)).toBeNull();
    const used = (utilizationBps: number | null) =>
      constraintRejection(
        capacity('a', { utilizationBps, requestBps: 10 }),
        { capacityReserveBps: 1_000 },
        null,
      );
    expect(used(8_990)).toBeNull();
    expect(used(8_991)).toBe('capacity');
    expect(used(null)).toBe('capacity');
    expect(constraintRejection(metered('m'), { capacityReserveBps: 1_000 }, null)).toBeNull();
  });
});

describe('what the policy and incidents add to eligibility', () => {
  const check = (facts: object, options: Parameters<typeof source>[1] = {}, extra = {}) => {
    const candidate = source('a', options);
    const supply = candidate.supply;
    if (!supply || supply === 'unavailable') throw new Error('fixture without facts');
    return supplyRejection(candidate.source, { ...supply, ...facts }, criteria(extra));
  };

  it('never applies a strategy the agreement does not permit, not even the default', () => {
    const only = agreement({ permittedRoutingStrategies: ['PRIORITY'] });
    const refused = { reason: 'agreement_scope', clause: 'routing_strategy' };
    expect(check({ agreement: only })).toEqual(refused);
    expect(check({ agreement: only, strategy: 'WEIGHTED' })).toEqual(refused);
    expect(check({ agreement: only, strategy: 'PRIORITY' })).toBeNull();
    expect(check({ agreement: agreement({ permittedRoutingStrategies: [] }) })).toEqual(refused);
  });

  it('takes only the workspace’s own sources for DEDICATED and dedicated-only policies', () => {
    const refused = { reason: 'not_dedicated_to_workspace' };
    const profile = { workspaceId: 'ws_1', segment: null, dataTags: [] };
    const workspace = { ...profile, dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' };
    const own = { dedicatedWorkspaceId: 'ws_1' };
    expect(check({ strategy: 'DEDICATED' })).toEqual(refused);
    expect(check({ workspace }, {}, { dedicatedOnly: true })).toEqual(refused);
    expect(check({ workspace, strategy: 'DEDICATED' }, own)).toBeNull();
    expect(check({ workspace }, own, { dedicatedOnly: true })).toBeNull();
  });

  it('leaves out an account an unresolved incident blocks for the model', () => {
    expect(check({ blockedBy: 'UNSUPPORTED_MODEL' })).toEqual({ reason: 'capability' });
    expect(check({ blockedBy: 'INVALID_CONFIGURATION' })).toEqual({ reason: 'account_state' });
  });
});
