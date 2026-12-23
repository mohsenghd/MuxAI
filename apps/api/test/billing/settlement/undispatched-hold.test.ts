// A request killed between its customer hold and its first dispatch mark: the sweep gives the hold
// back once, however many workers sweep; a request that was sent stays for an operator.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import {
  authorizeInput,
  balance,
  cents,
  expectReconciled,
  fund,
  id,
  legs,
  pricedModel,
  startHarness,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

it.each([
  ['never sent', false],
  ['sent', true],
])('a killed request that was %s', async (_, dispatched) => {
  const ws = id('ws');
  await fund(h, ws, 1_000);
  const input = authorizeInput(ws, modelId, cents(300));
  const { requestId } = input;
  const { reservationId } = await h.billing.authorize(input);
  if (!dispatched) h.fakes.undispatched.add(requestId);
  const sweep = () => h.app.get(ReservationsService).sweepExpired();

  await sweep(); // not expired: it may still be on its way
  expect(await balance(h, ws)).toEqual({ available: 7n * USD, reserved: 3n * USD });

  await h.prisma.reservation.update({
    where: { id: reservationId },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });
  await Promise.all(Array.from({ length: 5 }, sweep));
  await sweep();

  expect(
    await h.prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } }),
  ).toMatchObject(
    dispatched
      ? { status: 'RECONCILE', statusReason: 'EXPIRED_HOLD', charged: null, released: null }
      : { status: 'RELEASED', statusReason: 'UNDISPATCHED', charged: 0n, released: 3n * USD },
  );
  expect(await balance(h, ws)).toEqual(
    dispatched
      ? { available: 7n * USD, reserved: 3n * USD }
      : { available: 10n * USD, reserved: 0n },
  );
  const posted = await legs(h, { relatedRequestId: requestId });
  expect(posted.map(({ type }) => type)).toEqual(dispatched ? ['RESERVE'] : ['RESERVE', 'RELEASE']);
  expect(await h.prisma.usageRecord.count({ where: { requestId } })).toBe(0);
});
