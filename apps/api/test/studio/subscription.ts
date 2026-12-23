// A real subscription through the billing services: price, plan, checkout, operator approval and
// seat. Shared by the integration test and the manual browser server.
import { randomUUID } from 'node:crypto';
import type { INestApplicationContext, Type } from '@nestjs/common';
import { PLAN_TOOLS, type PlanInput, type SessionPrincipal } from '@muxai/contracts';
import { DEMO_MODELS } from '@muxai/gateway';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { PlansService } from '../../src/domains/billing/subscriptions/plans.service.ts';
import { SubscriptionsService } from '../../src/domains/billing/subscriptions/subscriptions.service.ts';
import { DemoCatalogService } from '../../src/domains/gateway/demo-catalog.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';

export function principalOf(
  userId: string,
  workspaceId: string,
  extra: Partial<SessionPrincipal> = {},
): SessionPrincipal {
  return {
    kind: 'session',
    userId,
    sessionId: 'studio-fixture',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
    ...extra,
  };
}

export interface Billing {
  operator: SessionPrincipal;
  /** Pays a wallet top-up, so there is credit that Studio must not touch. */
  fundWallet(admin: SessionPrincipal, amountToman: string): Promise<void>;
  /** Buys a plan and gives its first seat to `userId`. */
  subscribe(admin: SessionPrincipal, userId: string, plan?: Partial<PlanInput>): Promise<void>;
  /** Takes away every seat `userId` holds in the admin's workspace. */
  unassign(admin: SessionPrincipal, userId: string): Promise<void>;
}

export async function setUpBilling(app: INestApplicationContext): Promise<Billing> {
  const get = <T>(token: Type<T>): T => app.get(token, { strict: false });
  const identity = get(IdentityProvisioningService);
  const payments = get(PaymentsService);
  const user = await identity.ensureUser({
    email: `operator-${randomUUID()}@example.test`,
    password: `pw-${randomUUID()}`,
    name: 'Studio Operator',
    isPlatformOperator: true,
  });
  const operator = principalOf(user.id, '', { isPlatformOperator: true, role: 'MEMBER' });

  await get(DemoCatalogService).ensure();
  for (const model of DEMO_MODELS) {
    await get(PricingService).publishPublicPrice(operator, { modelId: model.id, prices: model.suggestedPrices });
  }

  const approve = async (admin: SessionPrincipal, paymentId: string): Promise<void> => {
    await payments.submit(admin, paymentId, `ref-${randomUUID().slice(0, 12)}`);
    await payments.approve(operator, paymentId);
  };

  return {
    operator,
    async fundWallet(admin, amountToman) {
      const payment = await payments.create(admin, { purpose: 'TOPUP', amountToman });
      await approve(admin, payment.id);
    },
    async subscribe(admin, userId, over = {}) {
      const plan = await get(PlansService).create(operator, {
        name: 'Studio fixture plan',
        description: '',
        monthlyPrice: '10.000000000',
        annualPrice: null,
        seatCount: 2,
        allowancePerSeat: '5.000000000',
        allowedModels: null,
        rateLimits: [],
        tools: [...PLAN_TOOLS],
        renewalRule: 'MANUAL',
        apiCreditGrant: '0.000000000',
        ...over,
      });
      const subscriptions = get(SubscriptionsService);
      const checkout = await subscriptions.checkout(admin, { planId: plan.id, interval: 'MONTHLY' });
      await approve(admin, checkout.payment.id);
      const subscription = await subscriptions.get(admin, checkout.subscriptionId);
      await subscriptions.assignSeat(admin, subscription.id, subscription.seats[0]!.id, userId);
    },
    async unassign(admin, userId) {
      const subscriptions = get(SubscriptionsService);
      for (const subscription of await subscriptions.list(admin)) {
        for (const seat of subscription.seats) {
          if (seat.user?.id === userId) await subscriptions.unassignSeat(admin, subscription.id, seat.id);
        }
      }
    },
  };
}
