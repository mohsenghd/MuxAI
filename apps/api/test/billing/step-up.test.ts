// The second factor on the billing routes, class by class: what moves money or changes what somebody
// owes asks a user who has a factor for a recent proof of it; everything else never does.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { startTestApp, type TestApp } from '../identity/helpers.ts';
import { FactoredOperator, fingerprint } from '../supply/adversarial/second-factor.ts';
import { DOLLAR_PRICES } from './harness.ts';
import { keepSharedState } from './shared-state.ts';
import { actors, billingWrites, send, works, type Request } from './write-routes.ts';

const SETTINGS = '/api/admin/billing/settings';
let t: TestApp;
let modelId: string;
let writes: ReturnType<typeof billingWrites>;
let restoreSharedState: () => Promise<void>;
const service = <T>(type: new (...args: never[]) => T): T => t.app.get<T>(type);
beforeAll(async () => {
  t = await startTestApp();
  restoreSharedState = await keepSharedState(t.db);
});
beforeEach(async () => {
  t.clock.reset();
  modelId = `model_${randomUUID()}`;
  await service(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  writes = billingWrites(t, modelId);
});
afterAll(async () => {
  await restoreSharedState();
  expect(await service(ReconciliationService).findDifferences()).toEqual([]);
  await t.app.close();
});

async function factored() {
  const factor = await FactoredOperator.create(t);
  const { userId } = factor.actor;
  const { workspaceId } = await t.db.membership.findFirstOrThrow({ where: { userId } });
  factor.outlive();
  return { factor, session: factor.session, ...actors(userId, workspaceId) };
}
it.each([
  ['moves money', 'money' as const],
  ['changes what is owed or priced', 'terms' as const],
])('%s: asks for a recent proof, writes nothing without it, works with it', async (_, kind) => {
  const { factor, session, ...who } = await factored();
  const guarded = await writes[kind](who);
  const before = await fingerprint(t);
  for (const request of guarded)
    expect(await send(session, request), request[1]).toEqual({
      status: 403,
      code: 'SECOND_FACTOR_STEP_UP',
    });
  expect(await fingerprint(t)).toEqual(before);
  expect((await factor.verify(factor.nextCode())).statusCode).toBe(200);
  await works(session, guarded);
});

it.each([
  ['moves money', 'money' as const],
  ['changes what is owed or priced', 'terms' as const],
])('%s: is as before for a user without a second factor', async (_, kind) => {
  const { session, ...who } = await writes.plain();
  await works(session, await writes[kind](who));
});

it('the rest works without a proof, with a second factor and without one', async () => {
  for (const { session, ...who } of [await factored(), await writes.plain()])
    await works(session, await writes.rest(who));
});

it('a setting or a plan status that is not plainly harmless asks for the proof', async () => {
  const { session, ...who } = await factored();
  const status = `/api/admin/plans/${(await writes.createPlan(who)).id}/status`;
  const odd: Request[] = [
    ['PATCH', SETTINGS, []],
    ['PATCH', SETTINGS, { payee: {} }],
    ['PATCH', SETTINGS, { Alerts: {} }],
    ...[{}, { active: null }, { active: 0 }, { active: 'false' }, [false]].map((body): Request => [
      'POST',
      status,
      body,
    ]),
  ];
  // An empty array has no key to object to; the schema refuses it.
  const [empty, ...others] = odd;
  expect((await send(session, empty!)).status).toBe(400);
  for (const request of others)
    expect((await send(session, request)).code, JSON.stringify(request)).toBe(
      'SECOND_FACTOR_STEP_UP',
    );
});
