// "Pause at once": an operator stops something while a request is on its way through the gateway. After
// the eligibility check the request holds capacity, reads the key and is marked as sent; whatever was
// stopped before that mark must not send it. Everything after the mark is in flight.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { atSeller, contracted, syntheticModel, type Contracted } from './contracted-world.ts';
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

const { prototype } = CapacityReservationsService;
const { reserve, markDispatched } = prototype;
type Moment = 'before the hold' | 'after the hold' | 'before the mark' | 'after the mark';
const chat = () => w.chat(customer, { model: modelId });

/** `requests` clients at once; the stop is committed when every one of them has reached the moment. */
async function caught(moment: Moment, stop: () => Promise<unknown>, requests = 1) {
  let here = 0;
  let open = () => {};
  let fail = (_: unknown) => {};
  const stopped = new Promise<void>((resolve, reject) => ([open, fail] = [resolve, reject]));
  const arrive = async () => {
    here += 1;
    if (here === requests) await stop().then(open, fail);
    await stopped;
  };
  const spies = [
    vi.spyOn(prototype, 'reserve').mockImplementation(async function (
      this: CapacityReservationsService,
      input,
    ) {
      if (moment === 'before the hold') await arrive();
      const held = await reserve.call(this, input);
      if (moment === 'after the hold') await arrive();
      return held;
    }),
    vi.spyOn(prototype, 'markDispatched').mockImplementation(async function (
      this: CapacityReservationsService,
      id,
    ) {
      if (moment === 'before the mark') await arrive();
      const marked = await markDispatched.call(this, id);
      if (moment === 'after the mark') await arrive();
      return marked;
    }),
  ];
  try {
    const answers = await Promise.all(Array.from({ length: requests }, chat));
    expect(here, 'every request was caught').toBeGreaterThanOrEqual(requests);
    return answers.map(({ statusCode }) => statusCode);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const ok = async (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object) => {
  const res = await w.raw(method, path, body);
  expect(res.statusCode, `${method} ${path}: ${res.body}`).toBeLessThan(300);
};
const STOPS: Record<string, (own: Contracted) => Promise<void>> = {
  'routing of the account is switched off': (own) =>
    ok('POST', `/accounts/${own.accountId}/routing`, { enabled: false }),
  'the pool is paused': (own) => ok('PATCH', `/pools/${own.poolId}`, { status: 'PAUSED' }),
  'the member is switched off': (own) =>
    ok('PUT', `/pools/${own.poolId}/members/${own.accountId}`, { enabled: false }),
  'the member is removed': (own) => ok('DELETE', `/pools/${own.poolId}/members/${own.accountId}`),
  'the connection is switched off': (own) =>
    ok('POST', `/connections/${own.connectionId}/enabled`, { enabled: false }),
  'the model is switched off on the connection': (own) =>
    ok('PUT', `/connections/${own.connectionId}/models`, { models: [] }),
  'the workspace is taken off the pool': (own) =>
    ok('PATCH', `/pools/${own.poolId}`, { authorizedWorkspaceIds: [] }),
  'the credential is removed': (own) => ok('DELETE', `/accounts/${own.accountId}/credential`),
};
const BEFORE: Moment[] = ['before the hold', 'after the hold', 'before the mark'];
const make = () => contracted(w, { customers: [customer], modelId, bundle: 1_000_000 });

describe.each(Object.entries(STOPS))('%s', (_, stop) => {
  it.each(BEFORE)('%s: nothing is sent', async (moment) => {
    const own = await make();
    const codes = await caught(moment, () => stop(own));
    const { accepted } = await atSeller(w, own.accountId);
    expect({ accepted, served: codes.filter((code) => code === 200).length }).toEqual({
      accepted: 0,
      served: 0,
    });
    await w.expectClosedBooks(customer, [own.accountId]);
  });

  it('the next request is refused, and one that was marked already ends in the books', async () => {
    const own = await make();
    expect(await caught('after the mark', () => stop(own))).toEqual([200]);
    expect((await chat()).statusCode).toBeGreaterThanOrEqual(400);
    expect((await atSeller(w, own.accountId)).accepted).toBe(1);
    await w.expectClosedBooks(customer, [own.accountId]);
  });
});

it('the way from the hold to the mark is short when nothing hangs', async () => {
  await make();
  const times = new Map<string, number>();
  const spans: number[] = [];
  const spies = [
    vi.spyOn(prototype, 'reserve').mockImplementation(async function (
      this: CapacityReservationsService,
      input,
    ) {
      const start = performance.now();
      const held = await reserve.call(this, input);
      if (held.ok) times.set(held.reservationId, start);
      return held;
    }),
    vi.spyOn(prototype, 'markDispatched').mockImplementation(async function (
      this: CapacityReservationsService,
      id,
    ) {
      const marked = await markDispatched.call(this, id);
      spans.push(performance.now() - times.get(id)!);
      return marked;
    }),
  ];
  const report: string[] = [];
  try {
    for (const clients of [1, 20, 60]) {
      spans.length = 0;
      for (let round = 0; round < 3; round += 1)
        await Promise.all(Array.from({ length: clients }, chat));
      spans.sort((a, b) => a - b);
      report.push(
        `${clients} clients: median ${spans[spans.length >> 1]!.toFixed(0)} ms, longest ${spans.at(-1)!.toFixed(0)} ms`,
      );
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  process.stderr.write(`${report.join('\n')}\n`);
  expect(spans).toHaveLength(180);
});

describe('a pause is late by', () => {
  it('no request, however many are between their check and their mark', async () => {
    const own = await make();
    await caught('after the hold', () => STOPS['the pool is paused']!(own), 25);
    expect((await atSeller(w, own.accountId)).accepted).toBe(0);
  });

  it('no request after the operator was told that the account has drained', async () => {
    const own = await make();
    let told: unknown;
    await caught('before the mark', async () => {
      await STOPS['the pool is paused']!(own);
      [told] = await w.ok<unknown[]>('GET', `/routing/drain?accountId=${own.accountId}`);
    });
    const { accepted } = await atSeller(w, own.accountId);
    expect(told).toMatchObject({ selectable: false, stoppedBy: ['NO_ACTIVE_POOL'] });
    const { drained } = told as { drained: boolean };
    expect({ drained, sentAfterwards: accepted }).not.toEqual({ drained: true, sentAfterwards: 1 });
  });

  it('no time, however long a request hangs there', async () => {
    const own = await make();
    await caught('before the mark', async () => {
      await STOPS['the pool is paused']!(own);
      const [held] = await w.reservations([own.accountId]);
      // One second before the hold runs out.
      w.t.clock.advance(held!.expiresAt.getTime() - w.t.clock.now().getTime() - 1_000);
    });
    const [held] = await w.reservations([own.accountId]);
    const late = held!.dispatchedAt
      ? (held!.dispatchedAt.getTime() - held!.createdAt.getTime()) / 1_000
      : null;
    expect({ accepted: (await atSeller(w, own.accountId)).accepted, late }).toEqual({
      accepted: 0,
      late: null,
    });
  });
});

it('a request that is stopped at the mark gives its hold back and goes to the next account', async () => {
  const own = await make();
  const other = await contracted(w, {
    customers: [customer],
    modelId,
    bundle: 1_000_000,
    supplierId: own.supplierId,
    agreementId: own.agreementId,
    poolId: own.poolId,
    connectionId: own.connectionId,
  });
  const both = [own, other];
  const ids = both.map(({ accountId }) => accountId);
  let first = '';
  const codes = await caught('after the hold', async () => {
    const [held] = await w.reservations(ids);
    first = held!.accountId;
    await STOPS['the member is switched off']!(both.find((one) => one.accountId === first)!);
  });
  const second = ids.find((id) => id !== first)!;
  expect(codes).toEqual([200]);
  expect((await atSeller(w, first)).accepted).toBe(0);
  expect((await atSeller(w, second)).accepted).toBe(1);
  expect(
    (await w.reservations(ids)).map(({ accountId, state, dispatchedAt }) => [
      accountId,
      state,
      dispatchedAt !== null,
    ]),
  ).toEqual([
    [first, 'RELEASED', false],
    [second, 'SETTLED', true],
  ]);
  await w.expectClosedBooks(customer, ids);
});

it('weight 0 is standby and no stop: a request on its way goes out, the next goes elsewhere', async () => {
  const own = await make();
  const other = await contracted(w, {
    customers: [customer],
    modelId,
    bundle: 1_000_000,
    supplierId: own.supplierId,
    agreementId: own.agreementId,
    poolId: own.poolId,
    connectionId: own.connectionId,
  });
  await w.strategy(own.poolId, 'WEIGHTED');
  let first = '';
  await caught('before the mark', async () => {
    const [held] = await w.reservations([own.accountId, other.accountId]);
    first = held!.accountId;
    await ok('PUT', `/pools/${own.poolId}/members/${first}`, { weight: 0, enabled: true });
  });
  const second = first === own.accountId ? other.accountId : own.accountId;
  expect((await atSeller(w, first)).accepted).toBe(1);
  for (let i = 0; i < 6; i += 1) expect((await chat()).statusCode).toBe(200);
  expect((await atSeller(w, first)).accepted).toBe(1);
  expect((await atSeller(w, second)).accepted).toBe(6);
  await w.expectClosedBooks(customer, [own.accountId, other.accountId]);
});
