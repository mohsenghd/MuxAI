// One request, one figure: however an attempt ended, the capacity engine, the gateway, billing and
// economics say the same about what it used, and an estimate is called an estimate everywhere.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NormalizedUsage, SupplyAccountEconomicsDto, SupplyUsageDto } from '@muxai/contracts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RequestLogService } from '../../../src/domains/gateway/request-log.service.ts';
import { chatBody, World, type Customer } from './world.ts';

let API = '';
let w: World;
beforeAll(async () => {
  w = await World.start();
  await w.t.app.listen(0, '127.0.0.1');
  API = await w.t.app.getUrl();
});
afterAll(async () => {
  await w.stop();
});

const send = (customer: Customer, extra: object, signal?: AbortSignal): Promise<string> =>
  fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${customer.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(chatBody(extra)),
    ...(signal ? { signal } : {}),
  })
    .then((res) => res.text())
    .catch(() => 'gone');

/** What one place says about one attempt. `null`: it says that it does not know. */
type Figure = { tokens: number; estimated: boolean } | null;
const figureOf = (usage: unknown): Figure => {
  const u = usage as NormalizedUsage | null;
  if (!u || u.source === 'unknown') return null;
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, source } = u;
  return {
    tokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
    estimated: source === 'estimated',
  };
};

it('in a mixed run every place has the same figure for every attempt', async () => {
  const { db } = w.t;
  const customer = await w.customer();
  const { workspaceId } = customer;
  // The silent account never states usage. Both serve in turn, so failures move between them.
  const one = await w.supply(customer, 1, { quota: [{ allowance: '1000' }] });
  const silent = await w.account({
    agreementId: one.agreementId,
    poolId: one.poolId,
    quota: [{ allowance: '1000' }],
    supplier: { estimatedOnly: true },
  });
  await w.strategy(one.poolId, 'ROUND_ROBIN');
  const accounts = [...one.accounts, silent];
  const both = async (extra: object) => {
    for (let i = 0; i < 4; i += 1) await send(customer, extra);
    // An account that failed is not chosen again at once.
    await w.advance(120_000);
  };

  await both({});
  await both({ stream: true });
  await both({ stream: true, stream_options: { include_usage: true } });
  await w.control.faults({ midStreamCut: { afterTokens: 5 } });
  await both({ stream: true });
  await both({});
  // The whole text arrives, the frame with the usage does not.
  await w.control.faults({ midStreamCut: { afterTokens: 100_000 } });
  await both({ stream: true });
  for (const fault of [
    { serverError: 503, times: 1 },
    { rateLimit: { scope: 'account', resetSeconds: 1 }, times: 1 },
  ] as const) {
    await w.control.faults(fault);
    await send(customer, {});
    await w.advance(120_000);
    await w.control.faults(fault);
    await send(customer, { stream: true });
    await w.advance(120_000);
  }
  await w.control.faults({ chunkDelayMs: 20 });
  for (const ms of [30, 120, 250, 400]) {
    await send(customer, { stream: true }, AbortSignal.timeout(ms));
    await send(customer, {}, AbortSignal.timeout(ms));
    await w.advance(120_000);
  }
  await w.control.faults({});
  const open = async () =>
    (await w.reservations(accounts)).filter((r) => r.state === 'HELD').length +
    (await db.gatewayRequest.count({ where: { workspaceId, completedAt: null } }));
  for (let i = 0; i < 400 && (await open()) > 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await open()).toBe(0);

  const wrong: unknown[] = [];
  const seen = new Set<string>();
  const totals = new Map(
    accounts.map((id) => [id, { tokens: 0, unknown: 0, upperBounds: 0, estimated: false }]),
  );
  const attempts = await db.gatewayAttempt.findMany({
    where: { request: { workspaceId } },
    include: { request: true },
    orderBy: { startedAt: 'asc' },
  });
  expect(attempts.length).toBeGreaterThan(35);
  for (const attempt of attempts) {
    const { requestId, sequence, result, supplyAccountId } = attempt;
    const record = await db.usageRecord.findUnique({
      where: { requestId },
      include: { attempts: { orderBy: { position: 'asc' } } },
    });
    const event = await db.supplyUsageEvent.findFirst({
      where: { requestId, attempt: sequence, kind: 'USAGE' },
    });
    const sameAttempt = record?.attempts.filter((a) => a.supplyAccountId === supplyAccountId);
    const gateway = figureOf(attempt.usage);
    const billing = figureOf(sameAttempt?.at(-1)?.usage);
    const counted: Figure = event && {
      tokens: Number(
        event.inputTokens + event.cachedInputTokens + event.cacheWriteTokens + event.outputTokens,
      ),
      estimated: event.usageSource === 'ESTIMATED',
    };
    let capacity = event?.upperBound ? null : counted;
    const kind = `${result} ${attempt.errorCode ?? '-'} ${attempt.failureClass ?? '-'}`;
    seen.add(kind);
    if (event?.upperBound && gateway) {
      // The caller hung up. The customer pays what arrived; the supplier may have gone on, so the
      // quota counts the most it can have been, and says that this is not a measurement.
      const honest = counted!.estimated && gateway.estimated && counted!.tokens >= gateway.tokens;
      if (result === 'aborted' && honest) capacity = gateway;
    }
    const places: Record<string, Figure> = { capacity, gateway, billing };
    if (result === 'success' && record) {
      places.record = {
        tokens: Number(
          record.inputTokens +
            record.cachedInputTokens +
            record.cacheWriteTokens +
            record.outputTokens,
        ),
        estimated: record.usageSource === 'ESTIMATED',
      };
      if (attempt.request.charged !== record.charged) wrong.push({ kind, charged: 'differs' });
    }
    const distinct = new Set(Object.values(places).map((f) => JSON.stringify(f)));
    if (distinct.size > 1) wrong.push({ kind, ...places });
    if (supplyAccountId && event) {
      const total = totals.get(supplyAccountId)!;
      if (capacity) total.tokens += capacity.tokens;
      else total.unknown += 1;
      if (event.upperBound) total.upperBounds += 1;
      total.estimated ||= event.usageSource === 'ESTIMATED';
    }
  }
  expect([...new Set(wrong.map((entry) => JSON.stringify(entry)))], [...seen].join('; ')).toEqual(
    [],
  );

  const from = new Date(Date.now() - 86_400_000).toISOString();
  const usage = await w.ok<SupplyUsageDto>('GET', `/usage?from=${from}&groupBy=account`);
  for (const id of accounts) {
    const { actual } = await w.ok<SupplyAccountEconomicsDto>('GET', `/accounts/${id}/economics`);
    const total = totals.get(id)!;
    expect(actual).toMatchObject({
      consumedTokens: String(total.tokens),
      unknownUsageAttempts: total.unknown,
      usageSource: total.estimated ? 'ESTIMATED' : 'MEASURED',
    });
    const row = usage.rows.find(({ key }) => key === id)!;
    expect(row).toMatchObject({
      unknownUsageAttempts: String(total.upperBounds),
      usageSource: total.estimated ? 'ESTIMATED' : 'MEASURED',
    });
  }
  await w.expectClosedBooks(customer, accounts);
}, 120_000);

it('the economics of an account say that a killed request is missing from them', async () => {
  const customer = await w.customer();
  const { accounts } = await w.supply(customer, 1);
  const [id = ''] = accounts;
  expect((await w.chat(customer)).statusCode).toBe(200);
  let died = () => {};
  const dead = new Promise<void>((resolve) => (died = resolve));
  const spy = vi.spyOn(RequestLogService.prototype, 'finished').mockImplementationOnce(() => {
    died();
    return new Promise(() => {}); // the process is gone: nothing after this happens
  });
  void w.chat(customer);
  await dead;
  spy.mockRestore();
  w.t.clock.advance(6 * 3_600_000);
  await w.sweep();
  await w.t.app.get(ReservationsService).sweepExpired();
  await w.t.app.get(InterruptedRequestsJob).run();

  const events = await w.t.db.supplyUsageEvent.findMany({ where: { accountId: id } });
  expect(events).toHaveLength(2);
  const counted = events.reduce((sum, e) => sum + Number(e.inputTokens + e.outputTokens), 0);
  const { actual } = await w.ok<SupplyAccountEconomicsDto>('GET', `/accounts/${id}/economics`);
  const complete = actual?.consumedTokens === String(counted);
  const admitted = (actual?.unknownUsageAttempts ?? 0) > 0;
  expect(complete || admitted, JSON.stringify({ counted, actual })).toBe(true);
  w.t.clock.reset();
});

// The gateway counts what was delivered of an answer that broke off. The engine takes that figure
// when it is given one, and the whole hold when it is not.
describe('an answer that broke off after some content', () => {
  const HOLD = 4_000;
  async function brokenOff(leave: boolean) {
    const customer = await w.customer();
    const { accounts } = await w.supply(customer, 1, {
      quota: [{ unit: 'TOKENS_OUTPUT', allowance: '100000' }],
    });
    await w.control.faults({
      chunkDelayMs: 20,
      ...(leave ? {} : { midStreamCut: { afterTokens: 5 } }),
    });
    const caller = new AbortController();
    const res = await fetch(`${API}/v1/chat/completions`, {
      method: 'POST',
      signal: caller.signal,
      headers: { authorization: `Bearer ${customer.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(chatBody({ stream: true, max_tokens: HOLD })),
    });
    let text = '';
    for await (const part of res.body!.pipeThrough(new TextDecoderStream())) {
      text += part;
      if (leave && /"content":"[^"]/.test(text)) break;
    }
    caller.abort();
    const event = async () =>
      w.t.db.supplyUsageEvent.findFirst({ where: { accountId: { in: accounts }, kind: 'USAGE' } });
    await expect.poll(event, { timeout: 5_000 }).not.toBeNull();
    await w.control.faults({});
    return (await event())!;
  }

  it('by the supplier: the limit counts what was delivered', async () => {
    const event = await brokenOff(false);
    expect(event).toMatchObject({ outputTokens: 5n, usageSource: 'ESTIMATED', upperBound: false });
  });

  it('by the caller: nobody knows what the supplier went on to do, so the whole hold counts', async () => {
    const event = await brokenOff(true);
    expect(event).toMatchObject({
      outputTokens: BigInt(HOLD),
      usageSource: 'ESTIMATED',
      upperBound: true,
    });
  });
});
