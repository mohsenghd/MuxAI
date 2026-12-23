// TEST FIXTURE ONLY: a billing port that accepts subscription-funded requests without a
// subscription, so Studio can be exercised end to end before (and independently of) entitlements.
import { BillingError } from '@muxai/contracts';
import type { Authorization, AuthorizeInput, BillingPort, Settlement, SettleInput } from '@muxai/contracts';

export class FakeSubscriptionBilling implements BillingPort {
  authorized: AuthorizeInput[] = [];
  settled: SettleInput[] = [];
  exhaustedUntil: string | null = null;

  async authorize(input: AuthorizeInput): Promise<Authorization> {
    if (input.funding !== 'subscription') throw new Error('studio must never use wallet funding');
    if (this.exhaustedUntil) {
      throw new BillingError('ALLOWANCE_EXHAUSTED', 'exhausted', { resetAt: this.exhaustedUntil });
    }
    this.authorized.push(input);
    return {
      reservationId: `res_${input.requestId}`,
      reserved: 1_000n,
      priceVersionId: 'price_fixture',
      unitPrices: { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n },
      maxLandedUnitCosts: null,
    };
  }
  async settle(input: SettleInput): Promise<Settlement> {
    this.settled.push(input);
    return { charged: 0n, released: 1_000n, usageRecordId: 'fixture', reconciliation: 'none' };
  }
  async release(): Promise<void> {}
  async estimateCost(): Promise<bigint> {
    return 1_000n;
  }
}
