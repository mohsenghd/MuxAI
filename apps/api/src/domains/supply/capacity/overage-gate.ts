// Bundle-only use where the seller charges beyond the prepaid amount by itself (D-P3-6). MuxAI's own
// count cannot bound that money: use outside MuxAI, counting differences and use the bundle does not
// cover are billed without MuxAI seeing them. Only a stop on the seller's side does.
//
// Pure. `reserve` decides with it on locked definitions; activation and the console ask it too.
import type {
  AccountOverageFacts,
  OverageControlGap,
  SupplierBalanceReport,
} from '@muxai/contracts';
import type { SupplyOverageControl, SupplyQuotaDefinition } from '@muxai/database';

/** Prepaid modes, and HYBRID while its overflow is not authorized. A documented stop is enough. */
export function underGate(facts: AccountOverageFacts): boolean {
  if (facts.overage === 'HARD_STOP') return false;
  if (facts.commercialMode === 'HYBRID') return facts.overflowCap === null;
  return facts.commercialMode !== 'METERED';
}

/** The agreement authorizes metered use beyond the bundle, with a cap for it. */
export const mayOverflow = (facts: AccountOverageFacts | null): boolean =>
  facts?.commercialMode === 'HYBRID' && facts.overflowCap !== null;

/** Whether the definition says that the seller goes on beyond it and charges. */
const goesOn = (d: SupplyQuotaDefinition, modelIds?: readonly string[]): boolean =>
  d.overflowMetered &&
  (!modelIds ||
    modelIds.some(
      (id) =>
        (d.modelIds.length === 0 || d.modelIds.includes(id)) &&
        (d.modelMultipliers as Record<string, string>)[id] !== '0',
    ));

/**
 * Whether a request needs a worst case on a cap, even one that fits: an estimate that was too low
 * is enough for the seller to charge. What was confirmed about its stop does not help against a
 * limit that says the seller goes on.
 */
export const needsWorstCase = (
  facts: AccountOverageFacts | null,
  definitions: SupplyQuotaDefinition[],
  modelIds?: readonly string[],
): boolean =>
  definitions.some((definition) => goesOn(definition, modelIds)) ||
  (mayOverflow(facts) && facts!.overage !== 'HARD_STOP');

export interface SellerSide {
  /** Newest first. */
  controls: SupplyOverageControl[];
  /** What the seller itself reported last, where it reports a balance. */
  balance: SupplierBalanceReport | null;
}

/** The newest statement of a kind, while it is in force and not too old. */
function inForce(
  controls: SupplyOverageControl[],
  kind: SupplyOverageControl['kind'],
  now: Date,
): SupplyOverageControl | null {
  const newest = controls.find((control) => control.kind === kind);
  return newest?.inForce && newest.asOf <= now && newest.validUntil > now ? newest : null;
}

export function sellerStops(facts: AccountOverageFacts, side: SellerSide, now: Date): boolean {
  if (facts.overage === 'HARD_STOP') return true;
  if (facts.supplierHardStopAvailable && inForce(side.controls, 'HARD_STOP_ENABLED', now)) {
    return true;
  }
  const zero = inForce(side.controls, 'SELLER_BALANCE', now);
  return (
    zero !== null &&
    zero.exposureCost === 0n &&
    zero.noAutoRecharge &&
    zero.noCreditLine &&
    !contradicts(side.balance, zero.asOf)
  );
}

/** The seller's own newer word: money on the account, or a debt it allowed. */
function contradicts(report: SupplierBalanceReport | null, since: Date): boolean {
  if (!report || new Date(report.reportedAt) <= since) return false;
  return report.balances.some(({ total }) => /[1-9]/.test(total));
}

/** The confirmed money the seller can take from a hybrid account; `null` = none is on file. */
export const confirmedExposure = ({ controls }: SellerSide, now: Date): bigint | null =>
  inForce(controls, 'SELLER_BALANCE', now)?.exposureCost ?? null;

/** Whether this limit makes MuxAI stop before the prepaid amount of the model is used up. */
export function bounds(
  definition: SupplyQuotaDefinition,
  modelId: string,
  facts: AccountOverageFacts,
  now: Date,
): boolean {
  const { modelIds, unit, renews, anchorAt, windowSeconds } = definition;
  if (modelIds.length > 0 && !modelIds.includes(modelId)) return false;
  if (!facts.chargeUnits.includes(unit)) return false;
  if ((definition.modelMultipliers as Record<string, string>)[modelId] === '0') return false;
  if (renews) return facts.commercialMode !== 'BUNDLE'; // a bundle does not come back
  return (anchorAt?.getTime() ?? 0) + (windowSeconds ?? 0) * 1_000 > now.getTime();
}

const blocksWhenStale = (d: SupplyQuotaDefinition): boolean =>
  // Without an expected report a limit never becomes stale, so the policy alone does nothing.
  d.stalePolicy === 'BLOCK_WHEN_STALE' && d.syncExpected && d.staleAfterSeconds !== null;

/** Every gap that stands for these models. With a stop of the seller only a missing limit can. */
export function gapsOf(
  facts: AccountOverageFacts,
  modelIds: readonly string[],
  definitions: SupplyQuotaDefinition[],
  side: SellerSide,
  now: Date,
): OverageControlGap[] {
  const bounding = modelIds.map((modelId) =>
    definitions.filter((definition) => bounds(definition, modelId, facts, now)),
  );
  const unbounded = bounding.length === 0 || bounding.some((limits) => limits.length === 0);
  const gaps: OverageControlGap[] = unbounded ? ['NO_BOUNDING_QUOTA'] : [];
  if (sellerStops(facts, side, now)) return gaps;
  gaps.unshift('NO_SUPPLIER_HARD_STOP');
  if (bounding.some((limits) => limits.length > 0 && !limits.some(blocksWhenStale))) {
    gaps.push('STALE_SNAPSHOT_ALLOWED');
  }
  if (!facts.exclusiveUse) gaps.push('NOT_EXCLUSIVE_USE');
  if (!facts.quotaReport) gaps.push('NO_SUPPLIER_USAGE_REPORT');
  return gaps;
}
