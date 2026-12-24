// Order of capacity sources: pool by pool, and inside a pool by the pool's strategy.
import type { RoutingStrategy } from '@muxai/contracts';
import type { RouteCandidate } from '../router.ts';
import { isDedicatedTo } from './eligibility.ts';
import { orderMembers } from './strategies.ts';
import type { MemberFacts, StrategyMember, StrategyOptions } from './strategies.ts';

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
export function groupByPool(
  routes: readonly RouteCandidate[],
  workspaceId: string,
  measure?: (route: RouteCandidate) => MemberFacts,
): PoolGroup[] {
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
        if (view && !members.has(view.accountId))
          members.set(view.accountId, {
            id: view.accountId,
            weight: view.pool.weight,
            priority: view.pool.memberPriority,
            ...(measure ? { facts: measure(route) } : {}),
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
  strategy: RoutingStrategy,
  options: number | StrategyOptions,
): RouteCandidate[] {
  const settings = typeof options === 'number' ? { cursor: options, now: Date.now() } : options;
  return orderMembers(strategy, pool.members, settings).flatMap((member) =>
    pool.routes
      .filter((route) => route.source?.accountId === member.id)
      .sort((a, b) => a.priority - b.priority || (a.routeId < b.routeId ? -1 : 1)),
  );
}

/**
 * How `requests` like the current one would spread over the members, one after another, starting
 * from the measured state. Each one uses up its share of the quota; a full member drops out.
 */
export function predictDistribution(
  members: readonly StrategyMember[],
  strategy: RoutingStrategy,
  options: StrategyOptions,
  requests: number,
): { counts: Map<string, number>; refused: number } {
  const state = members.map((member) => ({ ...member }));
  const counts = new Map(members.map((member) => [member.id, 0]));
  let refused = 0;
  for (let i = 0; i < requests; i += 1) {
    const open = state.filter(
      ({ facts }) => facts?.overflows || (facts?.remainingRequests ?? 1) >= 1,
    );
    const [first] = orderMembers(strategy, open, { ...options, cursor: options.cursor + i });
    if (!first) {
      refused += 1;
      continue;
    }
    counts.set(first.id, (counts.get(first.id) ?? 0) + 1);
    if (!first.facts) continue;
    const { utilizationBps, remainingRequests, requestBps } = first.facts;
    first.facts = {
      ...first.facts,
      utilizationBps: utilizationBps === null ? null : utilizationBps + requestBps,
      remainingRequests: remainingRequests === null ? null : Math.max(0, remainingRequests - 1),
    };
  }
  return { counts, refused };
}

const viewOf = (route: RouteCandidate | undefined) =>
  route?.supply && route.supply !== 'unavailable' ? route.supply.view : null;
