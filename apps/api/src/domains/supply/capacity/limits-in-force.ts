// What stands against taking an account out of a scope: a supplier's decision, a limit that is used
// or used up, requests that still run.
import type { ScopeLimitsInForce } from '@muxai/contracts';
import type { Tx } from './database.ts';
import { holdView, openHolds } from './enforcement-holds.service.ts';
import { appliesTo, loadStates, viewOf, type AccountScopes } from './quota-state.ts';
import { readScopeStates, scopeKeys, type ScopeKey } from './scope-state.ts';

/**
 * Only scopes against which something stands: the account, its groups nearest first, the agreement.
 * It takes no lock. The answer stays true only while the caller holds the counters of the account
 * and its groups (`lockCounters`); without them a request may reserve at the same moment.
 */
export async function readLimitsInForce(
  tx: Tx,
  scopes: AccountScopes,
  now: Date,
): Promise<ScopeLimitsInForce[]> {
  const holds = await openHolds(tx, scopes);
  const counters = await readScopeStates(tx, scopes);
  const definitions = await tx.supplyQuotaDefinition.findMany({
    where: appliesTo(scopes),
    orderBy: { id: 'asc' },
  });
  const states = await loadStates(tx, definitions, now);
  return scopeKeys(scopes)
    .map(({ scope, scopeId }): ScopeLimitsInForce => {
      const here = (key: ScopeKey) => key.scope === scope && key.scopeId === scopeId;
      const counter = counters.find(here);
      const limits = states.filter(({ definition }) => here(definition));
      const until = [counter?.exhaustedUntil, ...limits.map((limit) => limit.exhaustedUntil)]
        .filter((end) => end instanceof Date && end > now)
        .reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);
      return {
        scope,
        scopeId,
        holds: holds.filter(here).map(holdView),
        exhaustedUntil: until?.toISOString() ?? null,
        usedWindows: limits
          .filter(({ consumed, reserved }) => consumed > 0n || reserved > 0n)
          .map((limit) => viewOf(limit, now)),
        inFlight: scope === 'AGREEMENT' ? null : (counter?.inFlight ?? 0),
      };
    })
    .filter(
      ({ holds, exhaustedUntil, usedWindows, inFlight }) =>
        holds.length > 0 || exhaustedUntil !== null || usedWindows.length > 0 || Boolean(inFlight),
    );
}
