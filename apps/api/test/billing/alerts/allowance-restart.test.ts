// Allowance alerts have no outbox. That a restarted worker does not repeat them rests on the real
// notification store.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CLOCK,
  ENTITLEMENT_PORT,
  EVENT_BUS,
  NOTIFICATION_PORT,
  type Clock,
  type EntitlementPort,
  type EventBus,
  type NotificationPort,
} from '@muxai/contracts';
import { PrismaService } from '../../../src/common/prisma.service.ts';
import { AlertsService } from '../../../src/domains/billing/alerts/alerts.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import {
  createUser,
  createWorkspaceWith,
  startTestApp,
  type TestApp,
} from '../../identity/helpers.ts';
import { principalOf, setUpBilling } from '../../studio/subscription.ts';
import { attempt, authorizeInput, cents, DOLLAR_PRICES, providerUsage } from '../harness.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  await t.app.close();
});

it('is stored once for its reader, whatever happens to the worker', async () => {
  const billing = await setUpBilling(t.app);
  const user = await createUser(t);
  const workspaceId = await createWorkspaceWith(t, user);
  const admin = principalOf(user.userId, workspaceId);
  await billing.subscribe(admin, user.userId, { allowancePerSeat: '1.000000000' });

  const modelId = `alert-${randomUUID()}`;
  await t.app.get(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  const entitlements = t.app.get<EntitlementPort>(ENTITLEMENT_PORT, { strict: false });
  const usage = providerUsage({ outputTokens: cents(70) });
  const { reservationId } = await entitlements.authorize(
    authorizeInput(workspaceId, modelId, cents(70), { funding: 'subscription', principal: admin }),
  );
  await entitlements.settle({
    reservationId,
    usage,
    outcome: 'completed',
    attempts: [attempt({ usage })],
  });

  const freshWorker = () =>
    new AlertsService(
      t.app.get(PrismaService),
      t.app.get<NotificationPort>(NOTIFICATION_PORT, { strict: false }),
      t.app.get<EventBus>(EVENT_BUS, { strict: false }),
      t.app.get<Clock>(CLOCK, { strict: false }),
    );
  const stored = () =>
    t.db.notification.findMany({ where: { workspaceId, kind: 'allowance.threshold' } });
  await Promise.all([freshWorker().announceAllowances(), freshWorker().announceAllowances()]);
  await freshWorker().announceAllowances();
  expect(await stored()).toMatchObject([{ userId: user.userId }]);
});
