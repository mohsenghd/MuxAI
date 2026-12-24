// (h) Who gets how much of the traffic while many clients ask at once, what a reserve of an account is
// worth then, and whether asking for a preview leaves a trace.
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DistributionPreviewDto } from '@muxai/contracts';
import { REDIS } from '../../../src/common/tokens.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { atSeller, contracted, syntheticModel, type Contracted } from './contracted-world.ts';
import { fingerprint } from './second-factor.ts';
import { World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let modelId: string;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});
beforeEach(async () => {
  w.t.clock.reset();
  await w.retireAll();
  modelId = await syntheticModel(w);
});

/** Accounts of one pool; the engine's order of them is not the order of their weights. */
async function members(list: { weight: number; bundle?: number }[]): Promise<Contracted[]> {
  const made: Contracted[] = [];
  for (const { weight, bundle = 10_000_000 } of list) {
    const [first] = made;
    made.push(
      await contracted(w, {
        customers: [customer],
        modelId,
        bundle,
        member: { weight },
        ...(first && {
          supplierId: first.supplierId,
          agreementId: first.agreementId,
          poolId: first.poolId,
          connectionId: first.connectionId,
        }),
      }),
    );
  }
  return made;
}
const chat = () => w.chat(customer, { model: modelId });
/** `total` requests by `clients` that each send the next one when they have an answer. */
async function traffic(total: number, clients: number): Promise<number[]> {
  const codes: number[] = [];
  let left = total;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (left-- > 0) codes.push((await chat()).statusCode);
    }),
  );
  return codes;
}
const served = async (accounts: Contracted[]) =>
  Promise.all(accounts.map(async ({ accountId }) => (await atSeller(w, accountId)).accepted));
const preview = (requests: number) =>
  w.ok<DistributionPreviewDto>('POST', '/routing/preview-distribution', {
    modelId,
    workspaceId: customer.workspaceId,
    // What `chat` sends.
    inputTokens: 26,
    maxOutputTokens: 60,
    requests,
  });
const predicted = ({ rows }: DistributionPreviewDto, accounts: Contracted[]) =>
  accounts.map((own) => rows.find(({ accountId }) => accountId === own.accountId)?.requests);

type Case = [
  name: string,
  change: (all: Contracted[]) => Promise<unknown>,
  expected: [number, number, number],
];
const member = (own: Contracted, body: object) =>
  w.ok('PUT', `/pools/${own.poolId}/members/${own.accountId}`, body);
const CASES: Case[] = [
  ['with all of them', async () => {}, [50, 30, 20]],
  [
    'with the largest switched off',
    ([a]) => member(a!, { weight: 50, enabled: false }),
    [0, 60, 40],
  ],
  ['with the largest at weight 0', ([a]) => member(a!, { weight: 0, enabled: true }), [0, 60, 40]],
  [
    'with the largest held',
    ([a]) => w.ok('POST', '/holds', { scope: 'ACCOUNT', scopeId: a!.accountId, detail: 'called' }),
    [0, 60, 40],
  ],
];
describe('weights 50, 30 and 20 with 20 clients at once', () => {
  it.each(CASES)('%s', async (_, change, expected) => {
    const accounts = await members([{ weight: 50 }, { weight: 30 }, { weight: 20 }]);
    await w.strategy(accounts[0]!.poolId, 'WEIGHTED');
    await change(accounts);
    expect(predicted(await preview(100), accounts)).toEqual(expected);
    expect(new Set(await traffic(100, 20))).toEqual(new Set([200]));
    const counts = await served(accounts);
    counts.forEach((count, i) => {
      if (expected[i] === 0) expect(count, String(counts)).toBe(0);
      else expect(Math.abs(count - expected[i]!), String(counts)).toBeLessThanOrEqual(2);
    });
    await w.expectClosedBooks(
      customer,
      accounts.map(({ accountId }) => accountId),
    );
  });

  it('with the largest used up on the way: nobody is refused, its limit holds', async () => {
    const accounts = await members([{ weight: 50, bundle: 900 }, { weight: 30 }, { weight: 20 }]);
    await w.strategy(accounts[0]!.poolId, 'WEIGHTED');
    expect(new Set(await traffic(100, 20))).toEqual(new Set([200]));
    const seller = await atSeller(w, accounts[0]!.accountId);
    expect(seller.bundle.used).toBeLessThanOrEqual(900);
    expect(seller.overflow.units).toBe(0);
    const [a, b, c] = await served(accounts);
    process.stderr.write(`used up on the way: ${a}/${b}/${c}, bundle used ${seller.bundle.used}\n`);
    expect(a! + b! + c!).toBe(100);
    await w.expectClosedBooks(
      customer,
      accounts.map(({ accountId }) => accountId),
    );
  });
});

describe('a reserve of one account is a promise', () => {
  const RESERVE = 3_000;
  const BUNDLE = 5_000;
  const HELD = 86; // of one request
  /**
   * Clients whose requests are all planned before the first of them holds anything. `most` is what
   * the account had used and held together after any of the holds.
   */
  async function together(own: Contracted, work: () => Promise<number[]>, clients: number) {
    let most = 0n;
    let planned = 0;
    let open = () => {};
    const all = new Promise<void>((resolve) => (open = resolve));
    const { reserve } = CapacityReservationsService.prototype;
    const spy = vi
      .spyOn(CapacityReservationsService.prototype, 'reserve')
      .mockImplementation(async function (this: CapacityReservationsService, input) {
        if ((planned += 1) === clients) open();
        await all;
        const result = await reserve.call(this, input);
        for (const { consumed, reserved } of await w.t.db.supplyQuotaWindow.findMany({
          where: { definitionId: own.definitionId },
        }))
          if (consumed + reserved > most) most = consumed + reserved;
        return result;
      });
    try {
      const codes = await work();
      return { codes, most: Number(most) };
    } finally {
      spy.mockRestore();
    }
  }
  /** The same reserve as an amount of the account, as a share of every member, and as both. */
  const KINDS = {
    account: (own: Contracted) => ({
      accountReserves: [
        {
          accountId: own.accountId,
          reserveUnits: { unit: 'TOKENS_TOTAL', amount: String(RESERVE) },
        },
      ],
    }),
    pool: () => ({ capacityReserveBps: (RESERVE * 10_000) / BUNDLE }),
    both: (own: Contracted) => ({ ...KINDS.account(own), capacityReserveBps: 1_000 }),
  };
  const keep = (own: Contracted, kind: keyof typeof KINDS = 'account') =>
    w.strategy(own.poolId, 'WEIGHTED', { constraints: KINDS[kind](own) });

  it.each([
    ...([1, 2, 3, 4, 5] as const).map((round) => ['account', round] as const),
    ...([1, 2, 3, 4, 5] as const).map((round) => ['pool', round] as const),
    ['both', 1] as const,
  ])(
    'kept by %s: 60 requests at the same moment never hold or use more than the rest, round %i',
    async (kind) => {
      const accounts = await members([{ weight: 100, bundle: BUNDLE }, { weight: 1 }]);
      const [a] = accounts;
      await keep(a!, kind);
      const { codes, most } = await together(a!, () => traffic(150, 60), 60);
      expect(new Set(codes)).toEqual(new Set([200]));
      const { used } = (await atSeller(w, a!.accountId)).bundle;
      expect(most).toBeLessThanOrEqual(BUNDLE - RESERVE);
      expect(used).toBeLessThanOrEqual(BUNDLE - RESERVE);
      expect(used, 'and the rest is used').toBeGreaterThan(BUNDLE - RESERVE - 2 * HELD);
      await w.expectClosedBooks(
        customer,
        accounts.map(({ accountId }) => accountId),
      );
    },
  );

  it('and it is there for the workspace that the account is dedicated to', async () => {
    const [a] = await members([{ weight: 1, bundle: BUNDLE }]);
    await keep(a!);
    const { codes } = await together(a!, () => traffic(60, 60), 60);
    expect(codes.filter((code) => code === 200).length).toBeLessThanOrEqual(2_000 / HELD);
    await w.ok('PATCH', `/accounts/${a!.accountId}`, {
      dedicatedWorkspaceId: customer.workspaceId,
    });
    const mode = (dedicatedMode: string) =>
      w.ok('PUT', `/workspace-profiles/${customer.workspaceId}`, {
        segment: null,
        dataTags: [],
        dedicatedMode,
      });
    await mode('DEDICATED_ONLY');
    try {
      await traffic(150, 5);
    } finally {
      await mode('SHARED_ONLY');
    }
    const { used } = (await atSeller(w, a!.accountId)).bundle;
    expect(used).toBeGreaterThan(BUNDLE - 2 * HELD);
    expect(used).toBeLessThanOrEqual(BUNDLE);
    await w.expectClosedBooks(customer, [a!.accountId]);
  });
});

describe('a preview', () => {
  const redisState = async () => {
    const redis = w.t.app.get<Redis>(REDIS);
    const prefix = redis.options.keyPrefix ?? '';
    const state: Record<string, string> = {};
    const until: Record<string, number> = {};
    for (const key of (await redis.keys(`${prefix}*`)).sort()) {
      const name = key.slice(prefix.length);
      const life = await redis.pttl(name);
      // It ran out since the list was read.
      if (life === -2) continue;
      if (life >= 0) until[key] = Date.now() + life;
      const type = await redis.type(name);
      state[key] =
        type === 'string'
          ? String(await redis.get(name))
          : type === 'hash'
            ? JSON.stringify(await redis.hgetall(name))
            : type === 'zset'
              ? JSON.stringify(await redis.zrange(name, 0, -1, 'WITHSCORES'))
              : type;
    }
    return { state, until };
  };
  it.each([100, 1_000])('of %i requests changes nothing, and then comes true', async (requests) => {
    const accounts = await members([{ weight: 50 }, { weight: 30, bundle: 2_000 }, { weight: 20 }]);
    await w.strategy(accounts[0]!.poolId, 'WEIGHTED');
    await traffic(7, 1);
    const ids = accounts.map(({ accountId }) => accountId);
    await w.expectClosedBooks(customer, ids);
    // The first operator request of a minute writes who was active and how often he asked.
    await preview(1);
    const before = { tables: await fingerprint(w.t), redis: await redisState() };
    const sellers = await served(accounts);
    const plan = await preview(requests);
    await w.ok('POST', '/routing/simulate', { modelId, workspaceId: customer.workspaceId });
    const after = { tables: await fingerprint(w.t), redis: await redisState() };
    expect(after.tables).toEqual(before.tables);
    const old = before.redis.state;
    const now = after.redis.state;
    const moved = Object.keys({ ...old, ...now }).filter(
      // What had run out by itself in the meantime, like the counters of the sign-in, is no trace.
      (key) => old[key] !== now[key] && !(!(key in now) && before.redis.until[key]! <= Date.now()),
    );
    expect(moved.map((key) => `${key}: ${old[key]} -> ${now[key]}`)).toEqual([]);
    expect(Object.keys(old).length).toBeGreaterThan(0);
    expect(await served(accounts)).toEqual(sellers);
    if (requests > 100) return;
    // It takes the most that a request can use, so a small bundle lasts longer than foreseen.
    await traffic(requests, 1);
    const real = (await served(accounts)).map((count, i) => count - sellers[i]!);
    process.stderr.write(`preview ${String(predicted(plan, accounts))}, real ${String(real)}\n`);
    expect(real.reduce((sum, count) => sum + count, 0)).toBe(requests);
    expect(real[1]).toBeGreaterThanOrEqual(predicted(plan, accounts)[1]!);
  });
});
