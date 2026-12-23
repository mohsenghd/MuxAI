// S07 Tests 2 and 3: how a thousand requests spread over the accounts of a pool, one after another
// and from 20 clients at once.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MODEL, startSupply, type Supply } from './harness.ts';

const REQUESTS = 1_000;
const CLIENTS = 20;
const TIMEOUT = 180_000;

let s: Supply;
beforeAll(async () => {
  s = await startSupply();
});
afterAll(() => s.close());
beforeEach(() => s.reset());
afterEach(() => {
  // One charge per customer hold, one closing per capacity reservation.
  expect(s.h.billing.settled).toHaveLength(s.h.billing.authorized.length);
  for (const closings of s.capacity.closings.values()) expect(closings).toHaveLength(1);
});

async function send(clients: number): Promise<Record<string, number>> {
  let left = REQUESTS;
  const client = async (): Promise<void> => {
    while (left > 0) {
      left -= 1;
      expect((await s.h.chat({ model: MODEL, max_tokens: 8 })).statusCode).toBe(200);
    }
  };
  await Promise.all(Array.from({ length: clients }, client));
  const rows = await s.h.prisma.gatewayAttempt.groupBy({
    by: ['supplyAccountId'],
    where: { result: 'success', requestId: { in: s.capacity.settles.map(requestOf) } },
    _count: true,
  });
  const counts = Object.fromEntries(rows.map((row) => [row.supplyAccountId ?? '', row._count]));
  expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(REQUESTS);
  return counts;
}
const requestOf = ({ reservationId }: { reservationId: string }): string =>
  reservationId.split(':')[1] ?? '';

const TEN = Array.from({ length: 10 }, (_, i) => `acct-${i}`);
const equal = async (): Promise<void> => {
  await s.members(Object.fromEntries(TEN.map((id) => [id, {}])));
  await s.strategy('pool_1', 'ROUND_ROBIN');
};
const weighted = async (): Promise<void> => {
  await s.members({
    a: { pool: { weight: 50 } },
    b: { pool: { weight: 30 } },
    c: { pool: { weight: 20 } },
  });
  await s.strategy('pool_1', 'WEIGHTED');
};

describe('Test 2: ten equal accounts', () => {
  it(
    'gives each exactly 100 of 1,000 sequential requests',
    async () => {
      await equal();
      expect(await send(1)).toEqual(Object.fromEntries(TEN.map((id) => [id, 100])));
    },
    TIMEOUT,
  );

  it(
    'stays even under 20 parallel clients',
    async () => {
      await equal();
      const counts = Object.values(await send(CLIENTS));
      console.warn(`Test 2, ${CLIENTS} clients: ${Math.min(...counts)}-${Math.max(...counts)}`);
      expect(counts).toHaveLength(10);
      for (const count of counts) expect(Math.abs(count - 100)).toBeLessThanOrEqual(10);
    },
    TIMEOUT,
  );
});

describe('Test 3: weights 50, 30 and 20', () => {
  it(
    'gives exactly 500, 300 and 200 of 1,000 sequential requests',
    async () => {
      await weighted();
      expect(await send(1)).toEqual({ a: 500, b: 300, c: 200 });
    },
    TIMEOUT,
  );

  it(
    'keeps each share within one percentage point under 20 parallel clients',
    async () => {
      await weighted();
      const counts = await send(CLIENTS);
      console.warn(`Test 3, ${CLIENTS} clients: ${JSON.stringify(counts)}`);
      for (const [id, share] of [
        ['a', 500],
        ['b', 300],
        ['c', 200],
      ] as const)
        expect(Math.abs((counts[id] ?? 0) - share), id).toBeLessThanOrEqual(10);
    },
    TIMEOUT,
  );
});
