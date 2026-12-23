// Every case the usage query tells apart, as rows of its five tables, in a month no other test uses.
// Written directly: some of them need a crash or an operator to come about.
import type { Prisma } from '@muxai/database';
import type { Tx } from '../../../src/domains/supply/economics/database.ts';

export const FROM = new Date('2010-02-01T00:00:00.000Z');
export const TO = new Date('2010-03-01T00:00:00.000Z');
const INSIDE = new Date('2010-02-10T00:00:00.000Z');
const LAST_MOMENT = new Date(TO.getTime() - 1);
const BEFORE = new Date(FROM.getTime() - 1);

export const ACCOUNTS = ['lines-a', 'lines-b', 'lines-c'] as const;
const [A, B, C] = ACCOUNTS;

interface Attempt {
  account: string | null;
  result?: string;
  reached?: boolean;
  /** Tokens (input, output) and how they are known; null = no usage stored. */
  usage?: { source: string; tokens?: [number, number]; extra?: object } | null;
  cost?: bigint | null;
  allocated?: bigint | null;
  fixed?: boolean;
}
interface Engine {
  account: string;
  attempt?: number;
  kinds?: ('USAGE' | 'RECOVERED' | 'REVERSAL')[];
  upperBound?: boolean;
  at?: Date;
}
export interface Case {
  name: string;
  at?: Date;
  model?: string;
  workspace?: string;
  allowance?: boolean;
  paid?: bigint;
  promo?: bigint;
  refundedPaid?: bigint;
  refundedPromo?: bigint;
  /** Of the whole request; null = unknown. */
  cost?: bigint | null;
  /** Empty = billing never heard of the request. */
  attempts: Attempt[];
  engine?: Engine[];
}

const measured = (input: number, output: number, extra: object = {}): Attempt['usage'] => ({
  source: 'provider',
  tokens: [input, output],
  extra,
});
const ok = (account: string | null, over: Partial<Attempt> = {}): Attempt => ({
  account,
  usage: measured(100, 50),
  allocated: 60n,
  ...over,
});
const refused = (account: string | null, over: Partial<Attempt> = {}): Attempt =>
  ok(account, {
    result: 'rate_limited',
    usage: { source: 'estimated', tokens: [90, 0] },
    allocated: 36n,
    ...over,
  });

const EXPLICIT: Case[] = [
  { name: 'served by one account', paid: 1_000n, attempts: [ok(A)], engine: [{ account: A }] },
  {
    name: 'refused first, then served by the same account',
    paid: 1_000n,
    attempts: [refused(A), ok(A)],
  },
  {
    name: 'refused first, then served by another account',
    paid: 1_000n,
    attempts: [refused(A), ok(B)],
  },
  {
    name: 'refused without a usage figure',
    paid: 7n,
    attempts: [refused(A, { usage: null, allocated: null }), ok(B)],
  },
  {
    name: 'failover over three accounts, each with a fee',
    paid: 5_000n,
    cost: 33n,
    attempts: [
      ok(A, { result: 'error', cost: 5n }),
      ok(B, { result: 'timeout', cost: 7n, usage: null, allocated: null }),
      ok(C, { cost: 21n }),
    ],
  },
  {
    name: 'failed last on this account',
    attempts: [ok(A, { result: 'error' }), ok(B, { result: 'error', usage: null })],
  },
  {
    name: 'never reached the supplier',
    attempts: [ok(A, { result: 'error', reached: false, usage: null, allocated: null })],
  },
  {
    name: 'served at the provider level after an account failed',
    paid: 9n,
    cost: 4n,
    attempts: [ok(A, { result: 'error' }), ok(null, { fixed: false, allocated: null, cost: 4n })],
  },
  {
    name: 'usage unknown',
    paid: 11n,
    attempts: [ok(A, { usage: { source: 'unknown' }, allocated: null })],
  },
  {
    name: 'usage without a source',
    paid: 12n,
    attempts: [ok(A, { usage: { source: 'other', tokens: [5, 5] } })],
  },
  {
    name: 'usage estimated',
    paid: 13n,
    attempts: [ok(A, { usage: { source: 'estimated', tokens: [40, 2] } })],
  },
  { name: 'no planning rate', paid: 14n, attempts: [ok(A, { allocated: null })] },
  {
    name: 'other dimensions',
    paid: 15n,
    attempts: [
      ok(A, {
        usage: measured(1, 2, {
          cachedInputTokens: 3,
          cacheWriteTokens: 4,
          images: 5,
          audioSeconds: 1.2345,
          videoSeconds: 6.7,
        }),
      }),
    ],
  },
  {
    name: 'metered',
    paid: 100n,
    cost: 70n,
    attempts: [ok(B, { fixed: false, allocated: null, cost: 70n })],
  },
  { name: 'fee unknown', paid: 100n, cost: null, attempts: [ok(B, { cost: null })] },
  {
    name: 'fee unknown on one of two accounts',
    paid: 100n,
    cost: null,
    attempts: [ok(A, { result: 'error', cost: 3n }), ok(B, { cost: null })],
  },
  {
    name: 'open fee stated later by an operator',
    paid: 100n,
    cost: 50n,
    attempts: [ok(A, { result: 'error', cost: null }), ok(B, { cost: 20n })],
  },
  {
    name: 'cost stated above the known fees',
    paid: 100n,
    cost: 90n,
    attempts: [ok(A, { result: 'error', cost: 10n }), ok(B, { cost: 20n })],
  },
  {
    name: 'cost stated below the known fees',
    paid: 100n,
    cost: 15n,
    attempts: [ok(A, { result: 'error', cost: 10n }), ok(B, { cost: 20n })],
  },
  { name: 'paid credit, partly refunded', paid: 1_000n, refundedPaid: 400n, attempts: [ok(A)] },
  { name: 'promotional credit', promo: 800n, attempts: [ok(A)] },
  {
    name: 'promotional credit, partly refunded',
    promo: 800n,
    refundedPromo: 300n,
    attempts: [ok(A)],
  },
  {
    name: 'mixed credit, both refunded',
    paid: 500n,
    promo: 300n,
    refundedPaid: 200n,
    refundedPromo: 100n,
    attempts: [refused(B), ok(A)],
  },
  { name: 'allowance', allowance: true, paid: 640n, attempts: [ok(A)] },
  {
    name: 'upper bound beside delivered tokens',
    paid: 21n,
    attempts: [ok(A)],
    engine: [{ account: A, upperBound: true }],
  },
  {
    name: 'upper bound and unknown usage are one attempt',
    attempts: [ok(A, { usage: null })],
    engine: [{ account: A, upperBound: true }],
  },
  {
    name: 'two upper bounds, one unknown',
    attempts: [ok(A, { result: 'error', usage: null }), ok(A)],
    engine: [
      { account: A, upperBound: true },
      { account: A, attempt: 2, upperBound: true },
    ],
  },
  {
    name: 'upper bound on the other account of the request',
    paid: 22n,
    attempts: [ok(A, { result: 'error' }), ok(B)],
    engine: [
      { account: A, upperBound: true },
      { account: B, attempt: 2 },
    ],
  },
  {
    name: 'upper bound on an account billing did not record',
    paid: 23n,
    attempts: [ok(A)],
    engine: [{ account: A }, { account: C, attempt: 2, upperBound: true }],
  },
  {
    name: 'recovered upper bound',
    paid: 24n,
    attempts: [ok(B)],
    engine: [{ account: B, kinds: ['RECOVERED'], upperBound: true }],
  },
  {
    name: 'recovered upper bound that was replaced',
    paid: 25n,
    attempts: [ok(B)],
    engine: [{ account: B, kinds: ['RECOVERED', 'REVERSAL'], upperBound: true }],
  },
  {
    name: 'replaced by a counted figure',
    paid: 26n,
    attempts: [ok(B)],
    engine: [{ account: B, kinds: ['RECOVERED', 'REVERSAL', 'USAGE'] }],
  },
  {
    name: 'upper bound counted outside the range',
    paid: 27n,
    attempts: [ok(C)],
    engine: [{ account: C, upperBound: true, at: TO }],
  },
  { name: 'known to the engine only', attempts: [], engine: [{ account: A }] },
  {
    name: 'known to the engine only, no other usage on the line',
    model: 'model-z',
    attempts: [],
    engine: [{ account: C, upperBound: true }],
  },
  {
    name: 'known to the engine only, replaced',
    attempts: [],
    engine: [{ account: A, kinds: ['RECOVERED', 'REVERSAL'] }],
  },
  {
    name: 'known to the engine only, before the range',
    at: BEFORE,
    attempts: [],
    engine: [{ account: A }],
  },
  { name: 'at the first moment', at: FROM, paid: 31n, attempts: [ok(C)], engine: [{ account: C }] },
  {
    name: 'at the last moment',
    at: LAST_MOMENT,
    paid: 32n,
    attempts: [ok(C)],
    engine: [{ account: C }],
  },
  {
    name: 'just before the range',
    at: BEFORE,
    paid: 33n,
    attempts: [ok(C)],
    engine: [{ account: C, upperBound: true }],
  },
  {
    name: 'at the end of the range',
    at: TO,
    paid: 34n,
    attempts: [ok(C)],
    engine: [{ account: C, upperBound: true }],
  },
  {
    name: 'recorded inside, counted before',
    at: FROM,
    paid: 35n,
    attempts: [ok(C)],
    engine: [{ account: C, at: BEFORE }],
  },
  { name: 'another customer', workspace: 'space-2', paid: 41n, attempts: [ok(A)] },
  { name: 'another model', model: 'model-y', paid: 42n, attempts: [ok(A)] },
];

/** The same features in combinations nobody thought of. Always the same ones. */
function generated(count: number): Case[] {
  let seed = 20_100_201;
  const next = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
  const money = () => BigInt(next(2_000));
  return Array.from({ length: count }, (_, i): Case => {
    const paid = money();
    const allowance = next(5) === 0;
    const promo = allowance ? 0n : pick([0n, money()]);
    const attempts = Array.from({ length: next(4) }, (): Attempt => ({
      account: pick([...ACCOUNTS, ...ACCOUNTS, null]),
      result: pick(['success', 'error', 'rate_limited', 'timeout']),
      reached: next(6) !== 0,
      usage: pick([
        measured(next(500), next(500)),
        { source: 'estimated', tokens: [next(500), 0] as [number, number] },
        { source: 'unknown' },
        null,
      ]),
      cost: pick([0n, money(), null]),
      allocated: pick([money(), null]),
    }));
    return {
      name: `generated ${String(i)}`,
      at: pick([INSIDE, INSIDE, INSIDE, FROM, LAST_MOMENT, BEFORE, TO]),
      model: pick(['model-x', 'model-y']),
      workspace: pick(['space-1', 'space-2']),
      allowance,
      paid,
      promo,
      refundedPaid: pick([0n, paid / 3n]),
      refundedPromo: pick([0n, promo / 2n]),
      cost: pick([0n, money(), null]),
      attempts,
      engine: Array.from({ length: next(4) }, (__, k): Engine => ({
        account: pick(ACCOUNTS),
        attempt: k + 1,
        kinds: pick([
          ['USAGE'],
          ['USAGE'],
          ['RECOVERED'],
          ['RECOVERED', 'REVERSAL'],
          ['RECOVERED', 'REVERSAL', 'USAGE'],
        ] as const).slice() as Engine['kinds'],
        upperBound: next(2) === 0,
        at: pick([INSIDE, INSIDE, FROM, LAST_MOMENT, BEFORE, TO]),
      })),
    };
  });
}

export const CASES: readonly Case[] = [...EXPLICIT, ...generated(400)];

export async function store(tx: Tx, cases: readonly Case[]): Promise<void> {
  const price = await tx.priceVersion.create({
    data: { scope: 'PUBLIC', effectiveAt: FROM, createdAt: FROM },
  });
  const reservations: Prisma.ReservationCreateManyInput[] = [];
  const records: Prisma.UsageRecordCreateManyInput[] = [];
  const attempts: Prisma.UsageAttemptCreateManyInput[] = [];
  const holds: Prisma.SupplyCapacityReservationCreateManyInput[] = [];
  const events: Prisma.SupplyUsageEventCreateManyInput[] = [];
  const none = {
    inputTokens: 0n,
    cachedInputTokens: 0n,
    cacheWriteTokens: 0n,
    outputTokens: 0n,
    images: 0n,
    audioMs: 0n,
    videoMs: 0n,
  };
  cases.forEach((entry, index) => {
    const key = `lines-${String(index).padStart(4, '0')}`;
    const at = entry.at ?? INSIDE;
    const place = { modelId: entry.model ?? 'model-x', workspaceId: entry.workspace ?? 'space-1' };
    if (entry.attempts.length > 0) {
      const { paid = 0n, promo = 0n, refundedPaid = 0n, refundedPromo = 0n, cost = 0n } = entry;
      const charged = paid + promo;
      reservations.push({
        id: key,
        requestId: key,
        ...place,
        surface: 'api',
        funding: 'WALLET',
        status: 'SETTLED',
        amount: charged,
        priceVersionId: price.id,
        targetMarginBps: 0,
        estimate: {},
        budgetIds: [],
        expiresAt: at,
        createdAt: at,
        closedAt: at,
      });
      records.push({
        id: key,
        reservationId: key,
        requestId: key,
        ...place,
        ...none,
        reasoningTokens: 0n,
        requests: 1n,
        // The value of an allowance is in `charged`; nothing of it is paid credit or can be refunded.
        funding: entry.allowance ? 'SUBSCRIPTION' : 'WALLET',
        surface: 'api',
        outcome: 'COMPLETED',
        usageSource: 'PROVIDER',
        priceVersionId: price.id,
        computedCharge: charged,
        charged,
        chargedPaid: entry.allowance ? 0n : paid,
        chargedPromo: promo,
        refunded: entry.allowance ? 0n : refundedPaid + refundedPromo,
        refundedPaid: entry.allowance ? 0n : refundedPaid,
        supplierCost: cost,
        knownSupplierCost: 0n,
        reconciliationReasons: [],
        createdAt: at,
      });
    }
    entry.attempts.forEach((a, position) => {
      const {
        result = 'success',
        reached = true,
        usage = null,
        cost = 0n,
        allocated = null,
        fixed = true,
      } = a;
      attempts.push({
        id: `${key}-${String(position)}`,
        usageRecordId: key,
        position: position + 1,
        routeId: 'route',
        providerId: 'provider',
        upstreamModel: 'upstream',
        result,
        reachedProvider: reached,
        supplyAccountId: a.account,
        supplierCost: cost,
        costBasis: fixed ? 'FIXED_CAPACITY' : 'METERED',
        allocatedCost: allocated,
        ...(usage
          ? {
              usage: {
                source: usage.source,
                inputTokens: usage.tokens?.[0] ?? 0,
                outputTokens: usage.tokens?.[1] ?? 0,
                cachedInputTokens: 0,
                cacheWriteTokens: 0,
                images: 0,
                audioSeconds: 0,
                videoSeconds: 0,
                requests: 1,
                ...usage.extra,
              },
            }
          : {}),
      });
    });
    (entry.engine ?? []).forEach((e, i) => {
      const attempt = e.attempt ?? 1;
      const id = `${key}-h${String(i)}`;
      const same = {
        requestId: key,
        attempt,
        accountId: e.account,
        agreementId: 'agreement',
        providerId: 'provider',
        ...place,
      };
      holds.push({
        id,
        ...same,
        routeId: 'route',
        estimate: {},
        state: 'SETTLED',
        usageSource: 'MEASURED',
        createdAt: at,
        expiresAt: at,
        closedAt: at,
      });
      for (const kind of e.kinds ?? ['USAGE'])
        events.push({
          id: `${id}-${kind}`,
          reservationId: id,
          kind,
          ...same,
          ...none,
          requests: 1n,
          inputTokens: 9n,
          usageSource: 'MEASURED',
          upperBound: e.upperBound ?? false,
          occurredAt: e.at ?? at,
        });
    });
  });
  await tx.reservation.createMany({ data: reservations });
  await tx.usageRecord.createMany({ data: records });
  await tx.usageAttempt.createMany({ data: attempts });
  await tx.supplyCapacityReservation.createMany({ data: holds });
  await tx.supplyUsageEvent.createMany({ data: events });
}
