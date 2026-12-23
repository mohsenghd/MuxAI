// The supplier refused a request because a quota is used up. Its word counts more than MuxAI's
// own figures: nothing more is admitted on that limit until it resets.
import type { QuotaSignal } from '@muxai/contracts';
import type { Tx } from './database.ts';
import { openWindow, type AccountScopes, type QuotaState } from './quota-state.ts';
import { exhaustScope, type ScopeKey } from './scope-state.ts';

/** When neither the supplier nor the window says when: stop for this long, then try again. */
const UNKNOWN_RESET_MS = 60 * 60_000;

export interface Demand {
  state: QuotaState;
  amount: bigint;
}

/** `demands` are the locked definitions that applied to the refused request. */
export async function markExhausted(
  tx: Tx,
  scopes: AccountScopes & { modelId: string },
  demands: Demand[],
  signal: QuotaSignal | null,
  now: Date,
): Promise<void> {
  const reportedReset = futureTime(signal?.resetsAt ?? null, now);
  const limiting = limitingState(demands, signal);
  let windowId: string | null = null;
  if (limiting) {
    const { definition } = limiting;
    const window = await openWindow(tx, limiting, now);
    windowId = window.id;
    const until =
      reportedReset ?? limiting.endsAt ?? new Date(now.getTime() + unknownReset(limiting));
    await tx.supplyQuotaWindow.update({
      where: { id: window.id },
      data: {
        exhaustedAt: now,
        exhaustedUntil:
          window.exhaustedUntil && window.exhaustedUntil > until ? window.exhaustedUntil : until,
        ...(definition.windowKind === 'SUPPLIER_SCHEDULE' && !window.endsAt && reportedReset
          ? { endsAt: reportedReset }
          : {}),
      },
    });
  } else {
    await exhaustScope(
      tx,
      unmarkedScope(scopes, signal),
      reportedReset ?? new Date(now.getTime() + UNKNOWN_RESET_MS),
    );
  }
  await tx.supplyQuotaSnapshot.create({
    data: {
      accountId: scopes.accountId,
      definitionId: limiting?.definition.id ?? null,
      windowId,
      supplierKey: signal?.key ?? null,
      unit: limiting?.definition.unit ?? null,
      modelId: scopes.modelId,
      shared: signal?.scope === 'group',
      usageSource: 'SUPPLIER_REPORTED',
      resetsAt: reportedReset,
      reportedAt: now,
      receivedAt: now,
      outcome: 'EXHAUSTED',
    },
  });
}

/** The window the supplier names, else the fullest one of the scope it speaks about. */
function limitingState(demands: Demand[], signal: QuotaSignal | null): QuotaState | null {
  const touched = demands.filter(({ amount }) => amount > 0n).map(({ state }) => state);
  const of = (scope: string): QuotaState[] =>
    touched.filter(({ definition }) => definition.scope === scope);
  let candidates = touched;
  if (signal?.scope === 'account') candidates = of('ACCOUNT');
  if (signal?.scope === 'group') {
    const groups = of('QUOTA_GROUP');
    candidates = groups.length > 0 ? groups : of('AGREEMENT');
  }
  const named = candidates.filter(
    ({ definition }) => signal?.key !== undefined && definition.supplierKey === signal.key,
  );
  return (named.length > 0 ? named : candidates).reduce<QuotaState | null>(
    (fullest, state) => (fullest && fullness(fullest) >= fullness(state) ? fullest : state),
    null,
  );
}

/** Basis points of the usable allowance that are used or held. */
export function fullness({ usable, consumed, reserved, exhaustedUntil }: QuotaState): bigint {
  if (usable === 0n || exhaustedUntil) return 10_000n;
  const bps = ((consumed + reserved) * 10_000n) / usable;
  return bps > 10_000n ? 10_000n : bps;
}

function unmarkedScope(scopes: AccountScopes, signal: QuotaSignal | null): ScopeKey {
  if (signal?.scope !== 'group') return { scope: 'ACCOUNT', scopeId: scopes.accountId };
  const [nearest] = scopes.quotaGroupIds;
  return nearest === undefined
    ? { scope: 'AGREEMENT', scopeId: scopes.agreementId }
    : { scope: 'QUOTA_GROUP', scopeId: nearest };
}

function unknownReset({ definition }: QuotaState): number {
  const size = (definition.windowSeconds ?? Infinity) * 1_000;
  return Math.min(size, UNKNOWN_RESET_MS);
}

function futureTime(value: string | null, now: Date): Date | null {
  if (value === null) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) || at <= now ? null : at;
}
