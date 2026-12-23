// What a supplier's refusal costs: nothing, unless the supplier itself reports usage for it. The
// usage noted for it is an estimate of the capacity it took.
import { expect, it } from 'vitest';
import { emptyUsage, type NormalizedUsage, type RouteAttempt } from '@muxai/contracts';
import { assess } from '../../../src/domains/billing/charging/assessment.ts';
import { attempt, DOLLAR_PRICES, USD } from '../harness.ts';

const MILLION = 1_000_000;
const used = (source: NormalizedUsage['source']): NormalizedUsage => ({
  ...emptyUsage(source),
  inputTokens: MILLION,
  requests: 1,
});
const FEE = { ...DOLLAR_PRICES, input: USD / 10n };
const kinds: [string, Partial<RouteAttempt>][] = [
  ['metered supply', { landedUnitCosts: FEE }],
  [
    'fixed capacity with fees',
    { landedUnitCosts: FEE, costBasis: 'FIXED_CAPACITY', planningUnitCosts: DOLLAR_PRICES },
  ],
];
const assessed = (over: Partial<RouteAttempt>, usage = emptyUsage('unknown')) =>
  assess(
    { usage, outcome: 'failed', attempts: [attempt({ firstByteMs: null, ...over })] },
    DOLLAR_PRICES,
  );

it.each(kinds)(
  '%s: a refusal without reported usage is free and leaves nothing open',
  (_, kind) => {
    for (const [result, usage] of [
      ['rate_limited', used('estimated')],
      ['rate_limited', emptyUsage('unknown')],
      ['rate_limited', null],
      ['error', used('estimated')],
    ] as const) {
      expect(
        assessed({ ...kind, result, usage }),
        `${result} ${String(usage?.source)}`,
      ).toMatchObject({
        action: 'release',
        charge: 0n,
        supplierCost: 0n,
        reasons: [],
      });
    }
  },
);

it.each(kinds)('%s: usage the supplier reports for a failure is a cost', (_, kind) => {
  for (const result of ['rate_limited', 'error'] as const)
    expect(assessed({ ...kind, result, usage: used('provider') }).supplierCost).toBe(USD / 10n);
});

it.each(kinds)('%s: a broken-off answer costs what was delivered', (_, kind) => {
  for (const result of ['error', 'aborted', 'success'] as const) {
    const found = assessed({ ...kind, result, firstByteMs: 10, usage: used('estimated') });
    expect(found.supplierCost, result).toBe(USD / 10n);
    expect(found.reasons, result).toContain('SUPPLIER_COST_ESTIMATED');
  }
});

it.each(kinds)('%s: silence, an unknown failure and malformed usage stay unknown', (_, kind) => {
  for (const over of [
    { result: 'timeout', usage: null },
    { result: 'aborted', usage: null },
    { result: 'error', usage: null },
    { result: 'error', usage: emptyUsage('unknown') },
    { result: 'rate_limited', usage: { ...used('estimated'), inputTokens: -1 } },
  ] as const)
    expect(assessed({ ...kind, ...over }).supplierCost, over.result).toBeNull();
});

it('a refusal took capacity: it has a planning value, never an expense', () => {
  const [, fixed] = kinds[1]!;
  const { attempts, supplierCost } = assessed({
    ...fixed,
    result: 'rate_limited',
    usage: used('estimated'),
  });
  expect([attempts[0]?.allocated, supplierCost]).toEqual([USD, 0n]);
});
