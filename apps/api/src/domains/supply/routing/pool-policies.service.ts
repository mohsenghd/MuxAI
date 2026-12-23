import { Injectable, Logger } from '@nestjs/common';
import { BASIC_STRATEGIES, type BasicStrategy } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { PoolPolicies } from '../../gateway/supply/supply-ports.service.ts';

const isBasic = (value: string): value is BasicStrategy =>
  (BASIC_STRATEGIES as readonly string[]).includes(value);

@Injectable()
export class PoolPoliciesService implements PoolPolicies {
  private readonly logger = new Logger('PoolPolicies');

  constructor(private readonly prisma: PrismaService) {}

  async strategiesOf(poolIds: readonly string[]): Promise<Map<string, BasicStrategy>> {
    const rows = await this.prisma.client.supplyRoutingPolicy.findMany({
      where: { activePoolId: { in: [...poolIds] } },
      select: { poolId: true, strategy: true },
    });
    const strategies = new Map<string, BasicStrategy>();
    for (const { poolId, strategy } of rows) {
      if (isBasic(strategy)) strategies.set(poolId, strategy);
      else this.logger.error(`pool=${poolId} strategy ${strategy} is not implemented`);
    }
    return strategies;
  }
}
