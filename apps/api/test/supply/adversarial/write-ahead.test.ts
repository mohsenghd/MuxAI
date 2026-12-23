// A customer's hold is given back when no dispatch mark exists. That is only right if nothing can
// reach a supplier without a mark. A proxy in front of the supplier asks the database, over a
// connection of its own, at the moment the first byte arrives: only what is committed counts,
// because only that survives if the process is killed at this moment.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RequestLogService } from '../../../src/domains/gateway/request-log.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { plainRoute, type PlainRoute } from './plain-route.ts';
import { MODEL, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let database: Client;
let proxy: http.Server;
let url: string;
/** One entry per chat request that arrived at the proxy, with what was committed then. */
let contacts: { marked: boolean }[] = [];
let plain: PlainRoute;
let mixed: PlainRoute;

/** Marks there must be when the next request arrives. */
let expected = 0;

beforeAll(async () => {
  let target = '';
  proxy = http.createServer((req, res) => {
    // Headers are here: bytes have left the gateway.
    const isChat = req.method === 'POST' && req.url === '/v1/chat/completions';
    void (async () => {
      if (isChat) contacts.push({ marked: (await committedMarks()) >= expected });
      const to = new URL(req.url ?? '/', target);
      const forward = http.request(to, { method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      });
      forward.on('error', () => res.destroy());
      res.on('close', () => forward.destroy());
      req.pipe(forward);
    })();
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  w = await World.start({ SYNTHETIC_SUPPLIER_URL: url });
  target = w.supplier.url;
  database = new Client({ connectionString: w.t.env.DATABASE_URL });
  await database.connect();
  customer = await w.customer();
  plain = await plainRoute(w, url);
  mixed = await plainRoute(w, url, { capacity: true });
}, 60_000);
afterEach(async () => {
  await w.t.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS vega_ahead() CASCADE');
  await w.control.faults({});
  w.t.clock.reset();
  await w.retireAll();
});
afterAll(async () => {
  await database.end();
  await w.stop();
  await new Promise((resolve) => proxy.close(resolve));
});

const supplyFor = (name: string, count: number) =>
  w.supply(
    customer,
    count,
    name === MIXED ? { account: { providerId: mixed.capacityProviderId } } : {},
  );
const MIXED = 'capacity, then plain';
const models: [string, () => string][] = [
  ['capacity', () => MODEL],
  ['plain', () => plain.modelId],
  [MIXED, () => mixed.modelId],
];
const cases = models.flatMap(([name, model]) =>
  [false, true].map((stream) => [name, stream, model] as const),
);

describe('at the moment a request arrives at the supplier its mark is committed', () => {
  it.each(cases)('%s, stream=%s', async (name, stream, model) => {
    const { accounts } = await supplyFor(name, 2);
    const ask = async (count: number) => {
      contacts = [];
      for (let i = 0; i < count; i += 1) {
        // One after the other: the mark of this one is one more than there were.
        expected = 1 + (await committedMarks());
        await w.chat(customer, { model: model(), stream });
      }
      return contacts;
    };
    // The commit of the mark is made slow, so that a request that does not wait for it is caught.
    await w.t.db.$executeRawUnsafe(`CREATE FUNCTION vega_ahead() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_sleep(0.05); RETURN NULL; END $$`);
    for (const table of ['gateway_requests', 'supply_capacity_reservations'])
      await w.t.db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER vega_ahead AFTER UPDATE ON ${table}
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL)
        EXECUTE FUNCTION vega_ahead()`);

    const quiet = await ask(6);
    expect(quiet).toHaveLength(6);
    // A failing source is tried once more or left for another one: later contacts, same request.
    await w.control.faults({ serverError: 503, times: 1 });
    const failing = await ask(3);
    expect(failing.length).toBeGreaterThanOrEqual(3);
    expect([...quiet, ...failing].filter((contact) => !contact.marked)).toEqual([]);
    const plainServed = (await w.supplierSideOf(plain, mixed)).accepted;
    if (name === 'plain') expect(plainServed).toBeGreaterThan(0);
    if (name !== 'plain') expect(await w.accepted(accounts)).toBeGreaterThan(0);
  });
});

/** Requests with a mark that keeps the customer's hold from being given back. */
async function committedMarks(): Promise<number> {
  const { rows } = await database.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM gateway_requests
      WHERE workspace_id = $1 AND dispatched_at IS NOT NULL`,
    [customer.workspaceId],
  );
  return rows[0]!.n;
}

describe('a mark that cannot be stored: nothing leaves the gateway', () => {
  it.each(cases)('%s, stream=%s', async (name, stream, model) => {
    const { accounts } = await supplyFor(name, 1);
    await w.t.db.$executeRawUnsafe(`CREATE FUNCTION vega_ahead() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'vega: database failure'; END $$`);
    await w.t.db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER vega_ahead AFTER UPDATE
      ON gateway_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL)
      EXECUTE FUNCTION vega_ahead()`);
    contacts = [];
    const res = await w.chat(customer, { model: model(), stream });
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(500);
    expect(contacts).toEqual([]);
    await w.expectClosedBooks(customer, accounts);
  });
});

/** The process was not dead, only asleep: its request goes on after everybody gave it up. */
describe('a request that sleeps until it was given up, and wakes up', () => {
  /** The next call waits before, or right after, the original. */
  function sleep(target: object, method: string, moment: 'before' | 'after') {
    const methods = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = methods[method]!;
    let wake = () => {};
    let asleep = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    const reached = new Promise<void>((resolve) => (asleep = resolve));
    const pause = async () => {
      asleep();
      await woken;
    };
    const spy = vi.spyOn(methods, method).mockImplementationOnce(async function (
      this: unknown,
      ...args
    ) {
      if (moment === 'before') await pause();
      const result = await original.apply(this, args);
      if (moment === 'after') await pause();
      return result;
    });
    return { reached, wake, restore: () => spy.mockRestore() };
  }
  const requestsOf = () => RequestLogService.prototype;
  const capacityOf = () => CapacityReservationsService.prototype;
  type Moment = [string, () => object, string, 'before' | 'after', sent: 0 | 1, plain?: true];
  const moments: Moment[] = [
    ['before the capacity hold', capacityOf, 'reserve', 'before', 0],
    ['after the capacity hold', capacityOf, 'reserve', 'after', 0],
    ['before the mark of the capacity', capacityOf, 'markDispatched', 'before', 0],
    ['between the two marks', capacityOf, 'markDispatched', 'after', 0],
    ['before the mark of the request', requestsOf, 'dispatching', 'before', 0],
    ['before the mark, metered', requestsOf, 'dispatching', 'before', 0, true],
    ['after both marks', requestsOf, 'dispatching', 'after', 1],
    ['after the mark, metered', requestsOf, 'dispatching', 'after', 1, true],
  ];
  const cases = moments.flatMap((moment) =>
    [false, true].map((stream): [string, boolean, Moment] => [moment[0], stream, moment]),
  );
  it.each(cases)(
    '%s, stream=%s',
    async (_name, stream, [, target, method, moment, sent, metered]) => {
      const { accounts } = await w.supply(customer, 1);
      const charges = () =>
        w.t.db.usageRecord.count({
          where: { workspaceId: customer.workspaceId, charged: { gt: 0n } },
        });
      const before = await charges();
      const gate = sleep(target(), method, moment);
      contacts = [];
      const answer = w.chat(customer, { stream, ...(metered ? { model: plain.modelId } : {}) });
      const request = () =>
        w.t.db.gatewayRequest.findFirstOrThrow({
          where: { workspaceId: customer.workspaceId },
          orderBy: { createdAt: 'desc' },
        });
      const hold = async () =>
        (
          await w.t.db.reservation.findFirstOrThrow({
            where: { requestId: (await request()).id },
          })
        ).status;
      try {
        await gate.reached;
        // Time enough for every job of a worker to give the request up, in any order, twice.
        w.t.clock.advance(6 * 3_600_000);
        for (let pass = 0; pass < 2; pass += 1) {
          await w.sweep();
          await w.t.app.get(ReservationsService).sweepExpired();
          await w.t.app.get(InterruptedRequestsJob).run();
        }
        expect(await hold()).toBe(sent ? 'RECONCILE' : 'RELEASED');
      } finally {
        gate.wake();
        gate.restore();
      }
      const res = await answer;
      // Given back: nothing leaves any more. Still held: the answer may come, and is paid once.
      expect(contacts, res.body).toHaveLength(sent);
      expect(await charges()).toBe(before + sent);
      expect(await hold()).toBe(sent ? 'SETTLED' : 'RELEASED');
      if (!sent) expect(res.statusCode).toBeGreaterThanOrEqual(500);
      await w.expectClosedBooks(customer, accounts);
    },
  );

  it('a second attempt is not made either', async () => {
    const { accounts } = await w.supply(customer, 2);
    await w.control.faults({ serverError: 503, times: 1 });
    contacts = [];
    let calls = 0;
    let wake = () => {};
    let asleep = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    const reached = new Promise<void>((resolve) => (asleep = resolve));
    const original = RequestLogService.prototype.dispatching;
    const spy = vi
      .spyOn(RequestLogService.prototype, 'dispatching')
      .mockImplementation(async function (this: RequestLogService, ...args) {
        if ((calls += 1) === 2) {
          asleep();
          await woken;
        }
        return original.apply(this, args);
      });
    const answer = w.chat(customer);
    try {
      await reached;
      w.t.clock.advance(6 * 3_600_000);
      await w.sweep();
      await w.t.app.get(ReservationsService).sweepExpired();
      await w.t.app.get(InterruptedRequestsJob).run();
    } finally {
      wake();
      await answer;
      spy.mockRestore();
    }
    expect((await answer).statusCode).toBeGreaterThanOrEqual(500);
    expect(contacts).toHaveLength(1);
    await w.expectClosedBooks(customer, accounts);
  });
});
