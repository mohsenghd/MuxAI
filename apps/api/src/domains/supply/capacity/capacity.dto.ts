import { formatNanoUsd } from '@muxai/contracts';
import type {
  AccountQuotaDto,
  AccountQuotaSummaryDto,
  BalanceThresholdDto,
  CapacityReservationDto,
  OverflowCapDto,
  QuotaDefinitionDto,
  QuotaReconciliationDto,
  QuotaRef,
  QuotaSnapshotDto,
  QuotaWindowDto,
  ReasonCode,
  SellerStopConfirmationDto,
  SupplyHoldDto,
} from '@muxai/contracts';
import type {
  SupplyBalanceThreshold,
  SupplyCapacityReservation,
  SupplyEnforcementHold,
  SupplyOverageControl,
  SupplyOverflowCap,
  SupplyQuotaDefinition,
  SupplyQuotaSnapshot,
  SupplyReconciliation,
} from '@muxai/database';
import type { AccountQuotaView } from './capacity-view.service.ts';
import { roomOf } from './overflow.ts';
import { confidenceOf, type QuotaWindowDetail } from './quota-state.ts';

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;
const text = (n: bigint | null): string | null => n?.toString() ?? null;

export function definitionDto(d: SupplyQuotaDefinition): QuotaDefinitionDto {
  const disabled = d.archivedAt ? { disabledReason: { code: 'QUOTA_ARCHIVED' } } : {};
  return {
    id: d.id,
    scope: d.scope,
    scopeId: d.scopeId,
    label: d.label,
    unit: d.unit,
    modelIds: d.modelIds,
    window: windowRule(d),
    coefficients: d.coefficients as QuotaDefinitionDto['coefficients'],
    modelMultipliers: d.modelMultipliers as Record<string, string>,
    allowance: d.allowance.toString(),
    supplierKey: d.supplierKey,
    syncExpected: d.syncExpected,
    staleAfterSeconds: d.staleAfterSeconds,
    stalePolicy: d.stalePolicy,
    safetyMarginBps: d.safetyMarginBps,
    reportToleranceBps: d.reportToleranceBps,
    overflowMetered: d.overflowMetered,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
    archivedAt: iso(d.archivedAt),
    allowedActions: ['update', 'archive'].map((action) => ({
      action,
      allowed: d.archivedAt === null,
      ...disabled,
    })),
  };
}

function windowRule(d: SupplyQuotaDefinition): QuotaDefinitionDto['window'] {
  const seconds = d.windowSeconds ?? 0;
  switch (d.windowKind) {
    case 'FIXED':
      return {
        kind: 'FIXED',
        seconds,
        anchorAt: (d.anchorAt ?? new Date(0)).toISOString(),
        renews: d.renews,
      };
    case 'ROLLING':
      return { kind: 'ROLLING', seconds, bucketSeconds: d.bucketSeconds ?? 1 };
    case 'CALENDAR':
      return {
        kind: 'CALENDAR',
        unit: d.calendarUnit ?? 'DAY',
        timeZone: d.timeZone ?? 'UTC',
        anchorDay: d.anchorDay ?? 1,
      };
    case 'SUPPLIER_SCHEDULE':
      return { kind: 'SUPPLIER_SCHEDULE', nextResetAt: iso(d.nextResetAt) };
  }
}

/** `syncSources`: by definition ID, who gave the last figure from outside. */
export function quotaDto(view: AccountQuotaView, syncSources: SyncSources): AccountQuotaDto {
  const { refusal, tightest, holds, windows, ...rest } = view;
  return {
    ...rest,
    refusal: refusal && {
      reason: reasonOf(refusal.reason, refusal.limitedBy),
      resetsAt: refusal.resetsAt,
    },
    windows: windows.map((window) => windowDto(window, syncSources)),
    tightest: tightest && { ...tightest, remaining: tightest.remaining.toString() },
    openHoldIds: holds.map((hold) => hold.id),
  };
}

export function quotaSummaryDto(
  view: AccountQuotaView,
  syncSources: SyncSources,
): AccountQuotaSummaryDto {
  const { windows, tightest, ...rest } = quotaDto(view, syncSources);
  const window = windows.find((w) => w.definitionId === tightest?.definitionId);
  return {
    ...rest,
    tightest: window && tightest ? { ...window, utilizationBps: tightest.utilizationBps } : null,
  };
}

export function reservationDto(r: SupplyCapacityReservation): CapacityReservationDto {
  const open = r.state === 'RECONCILE';
  return {
    id: r.id,
    requestId: r.requestId,
    attempt: r.attempt,
    accountId: r.accountId,
    agreementId: r.agreementId,
    poolId: r.poolId,
    modelId: r.modelId,
    workspaceId: r.workspaceId,
    state: r.state,
    stateReason: r.stateReason,
    estimate: r.estimate as CapacityReservationDto['estimate'],
    usageSource: r.usageSource,
    confidence: r.usageSource && confidenceOf(r.usageSource),
    createdAt: r.createdAt.toISOString(),
    dispatchedAt: iso(r.dispatchedAt),
    expiresAt: r.expiresAt.toISOString(),
    closedAt: iso(r.closedAt),
    allowedActions: [
      {
        action: 'resolve',
        allowed: open,
        ...(open
          ? {}
          : { disabledReason: { code: 'CAPACITY_NOT_IN_RECONCILE', params: { state: r.state } } }),
      },
    ],
  };
}

function reasonOf(code: string, limitedBy: QuotaRef): ReasonCode {
  const { kind, ...params } = limitedBy;
  return kind === 'none' ? { code } : { code, params };
}

export type SyncSources = ReadonlyMap<string, QuotaWindowDto['lastSyncSource']>;

function windowDto(w: QuotaWindowDetail, syncSources: SyncSources): QuotaWindowDto {
  return {
    ...w,
    lastSyncSource: w.lastSyncAt === null ? null : (syncSources.get(w.definitionId) ?? null),
    allowance: w.allowance.toString(),
    usableAllowance: w.usableAllowance.toString(),
    consumed: w.consumed.toString(),
    reserved: w.reserved.toString(),
    available: w.available.toString(),
  };
}

/** `newestId`: the entry of its kind that counts. */
export function confirmationDto(
  c: SupplyOverageControl,
  newestId: string | undefined,
  createdBy: SellerStopConfirmationDto['createdBy'],
  now: Date,
): SellerStopConfirmationDto {
  const { inForce, exposureCost } = c;
  const running = c.asOf <= now && c.validUntil > now;
  return {
    id: c.id,
    accountId: c.accountId,
    kind: c.kind,
    status: !inForce
      ? 'WITHDRAWN'
      : c.id !== newestId
        ? 'SUPERSEDED'
        : running
          ? 'IN_FORCE'
          : 'EXPIRED',
    balances: c.balances as SellerStopConfirmationDto['balances'],
    exposure: exposureCost === null ? null : formatNanoUsd(exposureCost),
    noAutoRecharge: c.noAutoRecharge,
    noCreditLine: c.noCreditLine,
    asOf: c.asOf.toISOString(),
    validUntil: c.validUntil.toISOString(),
    reason: c.reason,
    byUserId: c.createdByUserId,
    createdBy,
    createdAt: c.createdAt.toISOString(),
  };
}

/** `limit`: its own figure, or the agreement's; `null` = no overflow is authorized. */
export function overflowCapDto(
  row: SupplyOverflowCap,
  limit: bigint | null,
  createdBy: OverflowCapDto['createdBy'],
  now: Date,
): OverflowCapDto {
  const { scope, scopeId } = row;
  const closed =
    scope === 'AGREEMENT'
      ? 'OVERFLOW_CAP_OF_AGREEMENT'
      : row.archivedAt
        ? 'OVERFLOW_CAP_ARCHIVED'
        : null;
  const room = limit === null || row.archivedAt ? 0n : roomOf({ row, scope, scopeId, limit }, now);
  return {
    id: row.id,
    scope,
    scopeId,
    cap: limit === null ? null : formatNanoUsd(limit),
    held: formatNanoUsd(row.heldCost),
    spent: formatNanoUsd(row.spentCost),
    open: formatNanoUsd(row.openCost),
    room: formatNanoUsd(room),
    validFrom: row.validFrom.toISOString(),
    validTo: iso(row.validTo),
    reason: row.reason,
    createdByUserId: row.createdByUserId,
    createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: iso(row.archivedAt),
    allowedActions: ['update', 'lower', 'archive'].map((action) => ({
      action,
      allowed: closed === null,
      ...(closed === null ? {} : { disabledReason: { code: closed } }),
    })),
  };
}

export const balanceThresholdDto = (t: SupplyBalanceThreshold): BalanceThresholdDto => ({
  currency: t.currency,
  threshold: t.threshold,
  alertedAt: iso(t.alertedAt),
  updatedAt: t.updatedAt.toISOString(),
});

export function snapshotDto(s: SupplyQuotaSnapshot): QuotaSnapshotDto {
  return {
    id: s.id,
    accountId: s.accountId,
    definitionId: s.definitionId,
    supplierKey: s.supplierKey,
    unit: s.unit,
    modelId: s.modelId,
    shared: s.shared,
    usageSource: s.usageSource,
    confidence: confidenceOf(s.usageSource),
    allowance: text(s.allowance),
    consumed: text(s.consumed),
    resetsAt: iso(s.resetsAt),
    reportedAt: s.reportedAt.toISOString(),
    receivedAt: s.receivedAt.toISOString(),
    outcome: s.outcome,
    operatorUserId: s.operatorUserId,
    reason: s.reason,
  };
}

export function reconciliationDto(r: SupplyReconciliation): QuotaReconciliationDto {
  return {
    id: r.id,
    kind: r.kind,
    definitionId: r.definitionId,
    accountId: r.accountId,
    reservationId: r.reservationId,
    previousConsumed: r.previousConsumed.toString(),
    previousUsageSource: r.previousUsageSource,
    reportedConsumed: r.reportedConsumed.toString(),
    difference: (r.reportedConsumed - r.previousConsumed).toString(),
    resultingConsumed: r.resultingConsumed.toString(),
    adopted: r.adopted,
    beyondTolerance: r.beyondTolerance,
    usageSource: r.usageSource,
    confidence: confidenceOf(r.usageSource),
    asOf: r.asOf.toISOString(),
    operatorUserId: r.operatorUserId,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
  };
}

export function holdDto(h: SupplyEnforcementHold): SupplyHoldDto {
  return {
    id: h.id,
    scope: h.scope,
    scopeId: h.scopeId,
    cause: h.cause,
    originAccountId: h.originAccountId,
    incidentId: h.incidentId,
    detail: h.detail,
    placedAt: h.placedAt.toISOString(),
    liftedAt: iso(h.liftedAt),
    liftedByUserId: h.liftedByUserId,
    liftReason: h.liftReason,
    allowedActions: [
      {
        action: 'lift',
        allowed: h.liftedAt === null,
        ...(h.liftedAt ? { disabledReason: { code: 'HOLD_ALREADY_LIFTED' } } : {}),
      },
    ],
  };
}
