// Attacks on `Idempotency-Key`: whatever is repeated, wherever, one key is one contact with the
// supplier and one charge. Two API processes share the database.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { RetentionJob } from '../../../src/domains/gateway/jobs/retention.job.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
import { startTestApp, type TestApp } from '../../identity/helpers.ts';
import { chatBody, World, type Customer } from './world.ts';

let api = '';
let w: World;
let other: TestApp;
beforeAll(async () => {
  w = await World.start();
  await w.t.app.listen(0, '127.0.0.1');
  api = await w.t.app.getUrl();
  other = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: w.supplier.url } });
});
afterEach(async () => {
  await w.control.faults({});
  w.t.clock.reset();
  await w.retireAll();
});
afterAll(async () => {
  await other.app.close();
  await w.stop();
});

const ask = (apiKey: string, key: string, extra: object = {}, t: TestApp = w.t) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': key },
    payload: chatBody(extra),
  });
type Answer = Awaited<ReturnType<typeof ask>>;
const codeOf = (res: Answer) =>
  res.statusCode === 200 ? 'served' : res.json<{ error: { code: string } }>().error.code;
const charges = ({ workspaceId }: Customer) =>
  w.t.db.usageRecord.count({ where: { workspaceId, charged: { gt: 0n } } });

async function served(accounts = 1) {
  const customer = await w.customer();
  const supply = await w.supply(customer, accounts, { quota: [{ allowance: '10000' }] });
  return { customer, ...supply };
}

it('one key at two processes at the same moment: one contact, one charge', async () => {
  const { customer, accounts } = await served(2);
  for (let round = 1; round <= 8; round += 1) {
    const key = randomUUID();
    const answers = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        ask(customer.apiKey, key, {}, i % 2 === 0 ? w.t : other),
      ),
    );
    expect(answers.filter((res) => codeOf(res) === 'served')).toHaveLength(1);
    expect(new Set(answers.map((res) => res.statusCode))).toEqual(new Set([200, 409]));
    expect([await w.accepted(accounts), await charges(customer)]).toEqual([round, round]);
  }
  await w.expectClosedBooks(customer, accounts);
});

it('a key that is free again is taken by one of many, not by all', async () => {
  const { customer, accounts } = await served();
  for (let round = 1; round <= 5; round += 1) {
    const key = randomUUID();
    await w.ok('POST', `/accounts/${accounts[0]}/routing`, { enabled: false });
    expect((await ask(customer.apiKey, key)).statusCode).toBeGreaterThanOrEqual(400);
    await w.ok('POST', `/accounts/${accounts[0]}/routing`, { enabled: true });
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        ask(customer.apiKey, key, {}, i % 2 === 0 ? w.t : other),
      ),
    );
    expect(answers.filter((res) => codeOf(res) === 'served')).toHaveLength(1);
    expect([await w.accepted(accounts), await charges(customer)]).toEqual([round, round]);
  }
});

it('a key belongs to one workspace and one API key, and tells others nothing', async () => {
  const customers = [await w.customer(), await w.customer()] as const;
  const { accounts } = await w.supply([...customers], 1);
  const [one, two] = customers;
  const key = randomUUID();
  const first = await ask(one.apiKey, key);
  expect(codeOf(first)).toBe('served');
  // Somebody else's key with the same name is another key.
  expect(codeOf(await ask(two.apiKey, key))).toBe('served');
  expect(await w.accepted(accounts)).toBe(2);

  const second = await w.t.app
    .get(ApiKeyService)
    .create(one.workspaceId, one.principal, { name: 'second' });
  const answer = await ask(second.secret, key);
  expect(codeOf(answer)).toBe('idempotency_key_reused');
  const told = JSON.stringify([answer.body, answer.headers]);
  expect(told).not.toContain(String(first.headers['x-request-id']));
  expect(await w.accepted(accounts)).toBe(2);
});

it('after a refusal for lack of credit the same key buys the request once', async () => {
  const poor = await w.customer({ funded: false });
  const { accounts } = await w.supply(poor, 1);
  const key = randomUUID();
  for (let i = 0; i < 3; i += 1)
    expect((await ask(poor.apiKey, key)).statusCode).toBeGreaterThanOrEqual(400);
  expect(await w.accepted(accounts)).toBe(0);
  await w.fund(poor);
  const answers = await Promise.all(Array.from({ length: 10 }, () => ask(poor.apiKey, key)));
  expect(answers.filter((res) => codeOf(res) === 'served')).toHaveLength(1);
  expect([await w.accepted(accounts), await charges(poor)]).toEqual([1, 1]);
});

it('after a failure that reached the supplier the key runs nothing it could charge twice', async () => {
  const { customer, accounts } = await served();
  const key = randomUUID();
  await w.control.faults({ midStreamCut: { afterTokens: 3 } });
  const broken = await ask(customer.apiKey, key, { stream: true });
  expect(broken.statusCode).toBe(200);
  await w.control.faults({});
  await w.advance(600_000);
  const [accepted, charged] = [await w.accepted(accounts), await charges(customer)];
  for (const t of [w.t, other])
    expect(codeOf(await ask(customer.apiKey, key, { stream: true }, t))).toMatch(/^idempotency_/);
  expect([await w.accepted(accounts), await charges(customer)]).toEqual([accepted, charged]);
});

it('while the first answer is still streamed, and after its caller has gone', async () => {
  const { customer, accounts } = await served();
  const key = randomUUID();
  await w.control.faults({ chunkDelayMs: 100 });
  const abort = new AbortController();
  const res = await fetch(`${api}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${customer.apiKey}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify(chatBody({ stream: true })),
    signal: abort.signal,
  });
  await res.body!.getReader().read();
  const repeat = () => ask(customer.apiKey, key, { stream: true }, other);
  expect(codeOf(await repeat())).toBe('idempotency_request_in_progress');
  abort.abort();
  await w.control.faults({});
  let last = '';
  for (let i = 0; i < 200 && last !== 'idempotency_request_completed'; i += 1) {
    last = codeOf(await repeat());
    expect(last).toMatch(/^idempotency_/);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(last).toBe('idempotency_request_completed');
  expect([await w.accepted(accounts), await charges(customer)]).toEqual([1, 1]);
  await w.expectClosedBooks(customer, accounts);
});

it('ten thousand keys: bounded in size, removed after a day, and never early', async () => {
  const { customer } = await served();
  const { db } = w.t;
  const { workspaceId } = customer;
  const kept = randomUUID();
  const now = w.t.clock.now();
  await db.$executeRaw`
    INSERT INTO gateway_idempotency_keys
           (workspace_id, key_hash, fingerprint, request_id, created_at, expires_at)
    SELECT ${workspaceId}, md5('a' || i) || md5('b' || i), md5('c' || i) || md5('d' || i),
           'req-' || i, ${now}, ${new Date(now.getTime() + 86_400_000)}
      FROM generate_series(1, 10000) AS i`;
  const [size] = await db.$queryRaw<{ bytes: number }[]>`
    SELECT pg_total_relation_size('gateway_idempotency_keys')::int AS bytes`;
  expect(size!.bytes / 10_000).toBeLessThan(1_000);
  const count = () => db.gatewayIdempotencyKey.count({ where: { workspaceId } });
  const job = w.t.app.get(RetentionJob);

  await w.advance(43_200_000);
  const startedAt = performance.now();
  expect(codeOf(await ask(customer.apiKey, kept))).toBe('served');
  expect(performance.now() - startedAt).toBeLessThan(2_000);
  await job.run();
  expect(await count()).toBe(10_001);

  await w.advance(43_201_000);
  await job.run();
  expect(await count()).toBe(1);
  expect(codeOf(await ask(customer.apiKey, kept))).toBe('idempotency_request_completed');
});

it('refused calls without a valid API key or body leave no key behind', async () => {
  const { customer } = await served();
  const count = () => w.t.db.gatewayIdempotencyKey.count();
  const before = await count();
  await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      i % 2 === 0
        ? ask('mux_nobody', randomUUID())
        : ask(customer.apiKey, randomUUID(), { messages: 'no list' }),
    ),
  );
  expect(await count()).toBe(before);
});
