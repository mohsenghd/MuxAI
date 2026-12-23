// Order of capacity sources: pool by pool, and inside a pool by the pool's strategy.
import type { RouteCandidate } from '../router.ts';
import { isDedicatedTo } from './eligibility.ts';
import { orderMembers } from './strategies.ts';
import type { BasicStrategy, StrategyMember } from './strategies.ts';

export interface PoolGroup {
  poolId: string;
  members: StrategyMember[];
  /**
   * Same members with the same weights = same key. Requests with different eligible members must
   * not share a cursor: they would take turns on it and each kind would always meet the same member.
   */
  cursorKey: string;
  routes: RouteCandidate[];
}

/** Pools with capacity reserved for the workspace first, then by pool priority. */
export function groupByPool(routes: readonly RouteCandidate[], workspaceId: string): PoolGroup[] {
  const pools = new Map<string, { rank: [number, number]; routes: RouteCandidate[] }>();
  for (const route of routes) {
    const view = viewOf(route);
    if (!view) continue;
    const dedicated = isDedicatedTo(view, workspaceId);
    // An account reserved for the workspace may sit in a shared pool: it goes ahead of that pool.
    const key = `${view.pool.poolId}${dedicated ? ':dedicated' : ''}`;
    const pool = pools.get(key) ?? {
      rank: [dedicated ? 0 : 1, view.pool.poolPriority],
      routes: [],
    };
    pool.routes.push(route);
    pools.set(key, pool);
  }
  return [...pools.entries()]
    .sort(([a, { rank: x }], [b, { rank: y }]) => x[0] - y[0] || x[1] - y[1] || (a < b ? -1 : 1))
    .map(([key, pool]) => {
      const members = new Map<string, StrategyMember>();
      for (const route of pool.routes) {
        const view = viewOf(route);
        if (view)
          members.set(view.accountId, {
            id: view.accountId,
            weight: view.pool.weight,
            priority: view.pool.memberPriority,
          });
      }
      const sorted = [...members.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      return {
        poolId: viewOf(pool.routes[0])?.pool.poolId ?? '',
        members: sorted,
        cursorKey: `${key}|${sorted.map((member) => `${member.id}=${member.weight}`).join(',')}`,
        routes: pool.routes,
      };
    });
}

/** The pool's members in the order of its strategy; several routes of one account by priority. */
export function orderPool(
  pool: PoolGroup,
  strategy: BasicStrategy,
  cursor: number,
): RouteCandidate[] {
  return orderMembers(strategy, pool.members, cursor).flatMap((member) =>
    pool.routes
      .filter((route) => route.source?.accountId === member.id)
      .sort((a, b) => a.priority - b.priority || (a.routeId < b.routeId ? -1 : 1)),
  );
}

const viewOf = (route: RouteCandidate | undefined) =>
  route?.supply && route.supply !== 'unavailable' ? route.supply.view : null;
