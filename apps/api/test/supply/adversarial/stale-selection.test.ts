// Two API processes on one database, each with its own caches. One serves and is warm; an operator
// changes something through the other one. The very next request must already obey.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUPPLY_ACCOUNT_STATES } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import {
  createUser,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { at, MODEL, World, type Customer } from './world.ts';

let w: World;
let other: TestApp;
let operator: SessionClient;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  other = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url } });
  operator = await login(other, await createUser(other, { isPlatformOperator: true }));
  customer = await w.customer();
});
afterEach(async () => {
  w.t.clock.reset();
  await w.retireAll();
});
afterAll(async () => {
  await other.app.close();
  await w.stop();
});

type Method = Parameters<SessionClient['request']>[0];
/** Through the other process. */
async function change(method: Method, path: string, body?: object): Promise<void> {
  const res = await operator.request(method, path, body);
  expect(res.statusCode, `${method} ${path}: ${res.body}`).toBeLessThan(300);
}
const supply = (method: Method, path: string, body?: object) =>
  change(method, `/api/admin/supply${path}`, body);

type Source = Awaited<ReturnType<typeof source>>;
async function source(termEndsAt = at(29)) {
  const made = await w.supply(customer, 1, { termEndsAt });
  const [accountId = ''] = made.accounts;
  const [term] = await w.t.db.supplyTerm.findMany({ where: { accountId } });
  return { ...made, accountId, termId: term!.id };
}
const warm = async (requests = 6) => {
  for (let i = 0; i < requests; i += 1) {
    const res = await w.chat(customer);
    expect(res.statusCode, res.body).toBe(200);
  }
};

const CHANGES: [string, (s: Source) => Promise<void>][] = [
  [
    'the agreement is suspended',
    (s) => supply('POST', `/agreements/${s.agreementId}/suspend`, { reason: 'under review' }),
  ],
  [
    'the agreement is terminated',
    (s) => supply('POST', `/agreements/${s.agreementId}/terminate`, { reason: 'it is over' }),
  ],
  ['the pool is paused', (s) => supply('PATCH', `/pools/${s.poolId}`, { status: 'PAUSED' })],
  [
    'the workspace loses its access to the pool',
    async (s) => {
      const { workspaceId } = await w.customer({ funded: false });
      await supply('PATCH', `/pools/${s.poolId}`, { authorizedWorkspaceIds: [workspaceId] });
    },
  ],
  [
    'the account leaves the pool',
    (s) => supply('DELETE', `/pools/${s.poolId}/members/${s.accountId}`),
  ],
  [
    'routing of the account is switched off',
    (s) => supply('POST', `/accounts/${s.accountId}/routing`, { enabled: false }),
  ],
  [
    'the account is suspended',
    (s) =>
      supply('POST', `/accounts/${s.accountId}/transition`, { to: 'SUSPENDED', reason: 'review' }),
  ],
  [
    'the account is dedicated to somebody else',
    async (s) => {
      const { workspaceId } = await w.customer({ funded: false });
      await supply('PATCH', `/accounts/${s.accountId}`, { dedicatedWorkspaceId: workspaceId });
    },
  ],
  ['its credential is removed', (s) => supply('DELETE', `/accounts/${s.accountId}/credential`)],
  ...(['ACCOUNT', 'AGREEMENT'] as const).map((scope): [string, (s: Source) => Promise<void>] => [
    `a hold is placed on the ${scope}`,
    (s) =>
      supply('POST', '/holds', {
        scope,
        scopeId: scope === 'ACCOUNT' ? s.accountId : s.agreementId,
        detail: 'the supplier called',
      }),
  ]),
  [
    'a cost rate that breaks the margin is published',
    (s) =>
      supply('POST', '/cost-rates', {
        accountId: s.accountId,
        termId: s.termId,
        allowance: '1000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 8_000,
      }),
  ],
  [
    'the limit is lowered to what is used',
    async (s) => {
      const [quota] = await w.t.db.supplyQuotaDefinition.findMany({
        where: { scopeId: s.accountId },
      });
      await supply('PATCH', `/quota-definitions/${quota!.id}`, { allowance: '6' });
    },
  ],
  [
    'the term ends',
    async () => {
      // Nobody changes anything and no job runs: time passes.
      w.t.clock.advance(1_000_000);
    },
  ],
];

describe('nothing more is sent after', () => {
  it.each(CHANGES)('%s', async (name, apply) => {
    const s = await source(name === 'the term ends' ? at(0.01) : undefined);
    await warm();
    const before = await w.accepted(s.accounts);
    expect(before).toBe(6);
    await apply(s);
    const answers = await Promise.all(Array.from({ length: 20 }, () => w.chat(customer)));
    expect(new Set(answers.map((res) => res.statusCode < 400))).toEqual(new Set([false]));
    expect(await w.accepted(s.accounts)).toBe(before);
    const dispatched = (await w.reservations(s.accounts)).filter((r) => r.dispatchedAt !== null);
    expect(dispatched).toHaveLength(before);
    await w.expectClosedBooks(customer, s.accounts);
  });
});

const STOPS: [string, (s: Source) => Promise<void>][] = CHANGES.filter(([name]) =>
  [
    'the agreement is suspended',
    'the account is suspended',
    'routing of the account is switched off',
    'a hold is placed on the ACCOUNT',
  ].includes(name),
);
it.each(STOPS)(
  'while requests run %s: what leaves after that was committed is nothing',
  async (_, stop) => {
    let cutShort = 0;
    for (let run = 0; run < 4; run += 1) {
      const s = await source();
      await warm(2);
      // The change comes when the first few are answered and most of the others are not.
      let answered = 0;
      let reached = () => {};
      const few = new Promise<void>((resolve) => (reached = resolve));
      const running = Promise.all(
        Array.from({ length: 80 }, async () => {
          const res = await w.chat(customer);
          if ((answered += 1) === 1 + run * 8) reached();
          return res;
        }),
      );
      await few;
      await stop(s);
      const committed = Date.now();
      const answers = await running;
      if (new Set(answers.map((res) => res.statusCode === 200)).size === 2) cutShort += 1;
      const late = (await w.reservations(s.accounts)).filter(
        (r) => (r.dispatchedAt?.getTime() ?? 0) > committed,
      );
      expect(late, `run ${run}`).toEqual([]);
      await w.expectClosedBooks(customer, s.accounts);
      await w.retire(s.poolId);
    }
    // Some of the runs were really caught in the middle.
    expect(cutShort).toBeGreaterThan(0);
  },
  60_000,
);

describe('the account changes between its selection and the dispatch', () => {
  const SENDS = ['ACTIVE', 'LIMITED', 'EXPIRING', 'DEGRADED', 'QUOTA_EXHAUSTED', 'AWAITING_RESET'];
  it.each(SUPPLY_ACCOUNT_STATES.map((state) => [state, SENDS.includes(state)] as const))(
    'to %s: sent %s',
    async (state, sent) => {
      const s = await source();
      const { prototype } = CapacityReservationsService;
      const { reserve } = prototype;
      // The other process commits the state after the capacity is held, and nothing else changes.
      const spy = vi.spyOn(prototype, 'reserve').mockImplementationOnce(async function (
        this: CapacityReservationsService,
        input,
      ) {
        const held = await reserve.call(this, input);
        expect(held.ok).toBe(true);
        await other.db.supplyAccount.update({
          where: { id: s.accountId },
          data: {
            state,
            ...(state === 'ARCHIVED' ? { archivedAt: w.t.clock.now(), routingEnabled: false } : {}),
          },
        });
        return held;
      });
      const res = await w.chat(customer).finally(() => spy.mockRestore());
      expect([res.statusCode === 200, await w.accepted(s.accounts)]).toEqual([sent, sent ? 1 : 0]);
      const [reservation, ...more] = await w.reservations(s.accounts);
      expect(more).toEqual([]);
      expect(reservation?.state).toBe(sent ? 'SETTLED' : 'RELEASED');
      await w.expectClosedBooks(customer, s.accounts);
    },
  );
});

describe('settings of the gateway, which are kept for a moment', () => {
  const ROUTE = SYNTHETIC_MODELS[0]!.routeId;
  const cases: [string, string, object, object][] = [
    ['a route', `/api/admin/routes/${ROUTE}`, { enabled: false }, { enabled: true }],
    ['a model', `/api/admin/models/${MODEL}`, { enabled: false }, { enabled: true }],
  ];
  it.each(cases)('%s that is switched off stops within two seconds', async (_, path, off, on) => {
    const s = await source();
    await warm();
    await change('PATCH', path, off);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const before = await w.accepted(s.accounts);
      expect((await w.chat(customer)).statusCode).toBeGreaterThanOrEqual(400);
      expect(await w.accepted(s.accounts)).toBe(before);
    } finally {
      await change('PATCH', path, on);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    }
  });
});
