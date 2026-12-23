// What the router looks up about an account beyond the port's summary, for all accounts in one read.
import { Injectable } from '@nestjs/common';
import { SUPPLY_NO_RATE_MODEL_ID, type SupplyAccountSummary } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';

export interface ServiceFacts {
  /** Enabled member of a pool that is ACTIVE. */
  activePool: boolean;
  /** One of those pools takes DEGRADED accounts. */
  degradedAllowed: boolean;
  /** The provider connection exists and is switched on. */
  connected: boolean;
  /** The rate version in force prices at least one model. */
  rated: boolean;
}

@Injectable()
export class ServiceFactsLookup {
  constructor(private readonly prisma: PrismaService) {}

  /** Reads tables of the inventory and the gateway, as the router does; never writes them. */
  async of(
    accounts: readonly Pick<SupplyAccountSummary, 'id' | 'providerId'>[],
    at: Date,
  ): Promise<Map<string, ServiceFacts>> {
    if (accounts.length === 0) return new Map();
    const rows = await this.prisma.client.$queryRaw<(ServiceFacts & { id: string })[]>`
      SELECT account.id,
             COALESCE(pools.found, FALSE) AS "activePool",
             COALESCE(pools.degraded, FALSE) AS "degradedAllowed",
             EXISTS (SELECT 1 FROM gateway_providers p
                      WHERE p.id = account.provider_id AND p.enabled) AS connected,
             EXISTS (SELECT 1 FROM supply_cost_rates rate
                      WHERE rate.version_id = newest.version_id
                        AND rate.model_id IS DISTINCT FROM ${SUPPLY_NO_RATE_MODEL_ID}) AS rated
        FROM unnest(${accounts.map((a) => a.id)}::text[], ${accounts.map((a) => a.providerId)}::text[])
             AS account(id, provider_id)
        LEFT JOIN (
          SELECT m.account_id, TRUE AS found, BOOL_OR(p.allow_degraded) AS degraded
            FROM supply_pool_members m JOIN supply_pools p ON p.id = m.pool_id
           WHERE m.enabled AND p.status::text = 'ACTIVE' GROUP BY 1
        ) pools ON pools.account_id = account.id
        LEFT JOIN LATERAL (
          SELECT version_id FROM supply_cost_rates
           WHERE account_id = account.id AND valid_from <= ${at}
           ORDER BY valid_from DESC, sequence DESC LIMIT 1
        ) newest ON TRUE`;
    return new Map(rows.map(({ id, ...facts }) => [id, facts]));
  }
}
