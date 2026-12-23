import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { groupByPool, orderPool, type BasicStrategy } from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import type { CatalogRoute } from '../catalog.service.ts';
import { GatewayRedis } from '../state/gateway-redis.ts';
import { SupplyPorts } from './supply-ports.service.ts';

const DEFAULT_STRATEGY: BasicStrategy = 'ROUND_ROBIN';
const CURSOR_TTL_MS = 7 * 24 * 3_600_000;
const MAX_LOCAL_CURSORS = 1_000;

const NEXT = `
local value = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return value
`;

/** Capacity sources in the order they should be tried. */
@Injectable()
export class SupplyOrderService {
  private readonly logger = new Logger('SupplyOrder');
  private readonly local = new Map<string, number>();

  constructor(
    private readonly ports: SupplyPorts,
    private readonly redis: GatewayRedis,
  ) {}

  async order(routes: readonly CatalogRoute[], workspaceId: string): Promise<CatalogRoute[]> {
    if (routes.length === 0) return [];
    const pools = groupByPool(routes, workspaceId);
    const strategies = await this.strategiesOf(pools.map((pool) => pool.poolId));
    const ordered: CatalogRoute[] = [];
    for (const pool of pools) {
      const strategy = strategies.get(pool.poolId) ?? DEFAULT_STRATEGY;
      const cursor =
        strategy === 'PRIORITY' || pool.members.length < 2
          ? 0
          : await this.next(`${strategy}|${pool.cursorKey}`);
      // The pools hold the very objects that were passed in.
      ordered.push(...(orderPool(pool, strategy, cursor) as CatalogRoute[]));
    }
    return ordered;
  }

  private async strategiesOf(poolIds: string[]): Promise<Map<string, BasicStrategy>> {
    try {
      return (await this.ports.policies?.strategiesOf(poolIds)) ?? new Map();
    } catch (error) {
      this.logger.error(`pool policies not readable: ${describeError(error)}`);
      return new Map();
    }
  }

  /** 0, 1, 2, ... shared by all processes; while Redis is down each process counts for itself. */
  private async next(cursorKey: string): Promise<number> {
    const key = `gw:rr:${createHash('sha256').update(cursorKey).digest('hex').slice(0, 32)}`;
    try {
      return Number(await this.redis.run(NEXT, [key], [CURSOR_TTL_MS])) - 1;
    } catch {
      const value = this.local.get(key) ?? 0;
      if (this.local.size >= MAX_LOCAL_CURSORS) this.local.clear();
      this.local.set(key, value + 1);
      return value;
    }
  }
}
