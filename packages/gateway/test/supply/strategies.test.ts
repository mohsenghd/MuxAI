import { describe, expect, it } from 'vitest';
import {
  byPriority,
  groupByPool,
  orderPool,
  roundRobin,
  weighted,
  type StrategyMember,
} from '../../src/index.ts';
import { source } from './fixtures.ts';

const member = (id: string, weight = 1, priority = 100): StrategyMember => ({
  id,
  weight,
  priority,
});
const ids = (members: StrategyMember[]) => members.map((m) => m.id).join('');
const count = (pick: (cursor: number) => StrategyMember[], requests: number, from = 0) => {
  const hits: Record<string, number> = {};
  for (let cursor = from; cursor < from + requests; cursor += 1) {
    const first = pick(cursor)[0]!.id;
    hits[first] = (hits[first] ?? 0) + 1;
  }
  return hits;
};

describe('round robin', () => {
  it('rotates, and fails over around the circle', () => {
    const members = [member('c'), member('a'), member('b')];
    expect([0, 1, 2, 3].map((cursor) => ids(roundRobin(members, cursor)))).toEqual([
      'abc',
      'bca',
      'cab',
      'abc',
    ]);
    expect(roundRobin([], 5)).toEqual([]);
  });
});

describe('smooth weighted round robin', () => {
  const members = [member('a', 50), member('b', 30), member('c', 20)];

  it('gives exactly 500, 300 and 200 of 1,000 sequential requests, from any start', () => {
    for (const from of [0, 7, 123_456]) {
      expect(count((cursor) => weighted(members, cursor), 1_000, from)).toEqual({
        a: 500,
        b: 300,
        c: 200,
      });
    }
  });

  it('interleaves instead of sending bursts', () => {
    const sequence = Array.from({ length: 10 }, (_, i) => weighted(members, i)[0]!.id).join('');
    expect(sequence).toBe('abcaabacba');
  });

  it('fails over to the heaviest remaining member and keeps everyone', () => {
    expect(ids(weighted(members, 0))).toBe('abc');
    expect(ids(weighted(members, 1))).toBe('bac');
  });

  it('uses weight zero only when nothing else is left', () => {
    const pick = (cursor: number) => weighted([member('a', 0), member('b', 5)], cursor);
    expect(count(pick, 20)).toEqual({ b: 20 });
    expect(ids(pick(3))).toBe('ba');
    expect(count((c) => weighted([member('a', 0), member('b', 0)], c), 10)).toEqual({ a: 5, b: 5 });
    expect(weighted([], 1)).toEqual([]);
  });

  it('stays close to the proportion for very large weights', () => {
    const large = [member('a', 700_001), member('b', 299_999)];
    const { a = 0 } = count((cursor) => weighted(large, cursor), 10_000);
    expect(Math.abs(a - 7_000)).toBeLessThanOrEqual(1);
  });
});

it('priority: member priority, then weight, then a stable order', () => {
  expect(
    ids(byPriority([member('d', 1, 2), member('c', 1, 1), member('b', 9, 1), member('a', 1, 2)])),
  ).toBe('bcad');
});

describe('pools', () => {
  it('orders dedicated capacity first, then by pool priority', () => {
    const pools = groupByPool(
      [
        source('late', { pool: { poolId: 'p2', poolPriority: 20 } }),
        source('early', { pool: { poolId: 'p1', poolPriority: 10 } }),
        source('own', { dedicatedWorkspaceId: 'ws_1', pool: { poolId: 'p2', poolPriority: 20 } }),
      ],
      'ws_1',
    );
    expect(pools.map((pool) => [pool.poolId, pool.members.map((m) => m.id)])).toEqual([
      ['p2', ['own']],
      ['p1', ['early']],
      ['p2', ['late']],
    ]);
  });

  it('gives different sets of members different cursors, whatever their order', () => {
    const keyOf = (...accounts: string[]) =>
      groupByPool(
        accounts.map((id) => source(id)),
        'ws_1',
      )[0]!.cursorKey;
    expect(keyOf('a', 'b')).toBe(keyOf('b', 'a'));
    expect(keyOf('a', 'b')).not.toBe(keyOf('a', 'b', 'c'));
  });

  it('keeps every route of an account, by route priority', () => {
    const second = source('a', {}, { routeId: 'r2', priority: 1 });
    const [pool] = groupByPool([source('a'), source('b'), second], 'ws_1');
    const order = (cursor: number) =>
      orderPool(pool!, 'ROUND_ROBIN', cursor).map((r) => `${r.source!.accountId}:${r.routeId}`);
    expect(order(0)).toEqual(['a:r2', 'a:r', 'b:r']);
    expect(order(1)).toEqual(['b:r', 'a:r2', 'a:r']);
  });
});
