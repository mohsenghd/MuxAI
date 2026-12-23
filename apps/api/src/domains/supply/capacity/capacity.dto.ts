import type {
  AccountQuotaDto,
  AvailabilityView,
  QuotaDefinitionDto,
  QuotaReconciliationDto,
  QuotaRef,
  QuotaSnapshotDto,
  QuotaWindowDto,
  QuotaWindowView,
  ReasonCode,
  SupplyHoldDto,
} from '@muxai/contracts';
import type {
  SupplyEnforcementHold,
  SupplyQuotaDefinition,
  SupplyQuotaSnapshot,
  SupplyReconciliation,
} from '@muxai/database';
import { confidenceOf } from './quota-state.ts';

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
      return { kind: 'FIXED', seconds, anchorAt: (d.anchorAt ?? new Date(0)).toISOString() };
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

export function quotaDto(view: AvailabilityView): AccountQuotaDto {
  const { refusal, tightest, holds, windows, ...rest } = view;
  return {
    ...rest,
    refusal: refusal && {
      reason: reasonOf(refusal.reason, refusal.limitedBy),
      resetsAt: refusal.resetsAt,
    },
    windows: windows.map(windowDto),
    tightest: tightest && { ...tightest, remaining: tightest.remaining.toString() },
    openHoldIds: holds.map((hold) => hold.id),
  };
}

function reasonOf(code: string, limitedBy: QuotaRef): ReasonCode {
  const { kind, ...params } = limitedBy;
  return kind === 'none' ? { code } : { code, params };
}

function windowDto(w: QuotaWindowView): QuotaWindowDto {
  return {
    ...w,
    allowance: w.allowance.toString(),
    usableAllowance: w.usableAllowance.toString(),
    consumed: w.consumed.toString(),
    reserved: w.reserved.toString(),
    available: w.available.toString(),
  };
}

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
