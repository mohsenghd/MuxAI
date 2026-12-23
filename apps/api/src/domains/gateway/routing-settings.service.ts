import { Injectable } from '@nestjs/common';
import type { Principal, RoutingSettingsDto } from '@muxai/contracts';
import { DEFAULT_ROUTING_WEIGHTS, type RoutingWeights } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { AuditedChanges } from './admin/audited-changes.service.ts';

const ID = 'default';
const CACHE_MS = 5_000;

@Injectable()
export class RoutingSettingsService {
  private cached: { until: number; weights: RoutingWeights } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
  ) {}

  async get(): Promise<RoutingWeights> {
    if (this.cached && this.cached.until > performance.now()) return this.cached.weights;
    const row = await this.prisma.client.gatewayRoutingSettings.findUnique({ where: { id: ID } });
    const weights: RoutingWeights = row
      ? {
          costWeight: row.costWeight,
          reliabilityWeight: row.reliabilityWeight,
          latencyWeight: row.latencyWeight,
          capacityWeight: row.capacityWeight,
          balanceTolerance: row.balanceTolerance,
        }
      : { ...DEFAULT_ROUTING_WEIGHTS };
    this.cached = { until: performance.now() + CACHE_MS, weights };
    return weights;
  }

  async set(principal: Principal, input: RoutingSettingsDto): Promise<RoutingWeights> {
    await this.changes.run(principal, async (tx, note) => {
      await tx.gatewayRoutingSettings.upsert({
        where: { id: ID },
        create: { id: ID, ...input },
        update: input,
      });
      note({
        action: 'routing.updated',
        targetType: 'routing_settings',
        targetId: ID,
        metadata: { ...input },
      });
    });
    this.cached = null;
    return this.get();
  }
}
