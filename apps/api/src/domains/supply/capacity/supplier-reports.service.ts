// Figures from outside: a supplier's quota report, or an operator's confirmation of one.
//
// A report replaces what MuxAI counted up to the moment it describes; usage counted after that
// moment is added to it. A lower figure is believed only when nothing was counted since, and for a
// bundle only from an operator: what a late report gives back would be used a second time.
//
// A difference beyond the tolerance of the limit is told to operators once, not with every report.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, CLOCK, EVENT_BUS } from '@muxai/contracts';
import type {
  AuditPort,
  Clock,
  EventBus,
  ManualQuotaReport,
  Principal,
  SupplierQuotaReport,
  UsageSource,
} from '@muxai/contracts';
import type { SupplyQuotaSnapshotOutcome, SupplyQuotaWindow } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AccountStateService } from './account-state.service.ts';
import { inTransaction, type Tx } from './database.ts';
import {
  loadStates,
  lockDefinitions,
  openWindow,
  replaceConsumed,
  weakestSource,
  type QuotaState,
} from './quota-state.ts';

interface Figure {
  accountId: string;
  source: Extract<UsageSource, 'SUPPLIER_REPORTED' | 'MANUALLY_CONFIRMED'>;
  consumed: bigint;
  /** `null`: not stated. */
  allowance: bigint | null;
  resetsAt: Date | null;
  asOf: Date;
  operatorUserId: string | null;
  reason: string | null;
}

/** What a transaction found, for after its commit. */
interface Findings {
  /** A limit the supplier had called used up has room again. */
  roomAgain: boolean;
  differences: { reconciliationId: string; definitionId: string; adopted: boolean }[];
}

@Injectable()
export class SupplierReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly accountStates: AccountStateService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async record(
    accountId: string,
    report: SupplierQuotaReport | ManualQuotaReport,
    principal: Principal | null = null,
  ): Promise<void> {
    const { roomAgain, differences } = await (report.source === 'manual'
      ? this.recordManual(accountId, report, principal)
      : this.recordSupplier(accountId, report));
    for (const difference of differences) {
      this.events.publish({
        type: 'supply.usage_difference',
        accountId,
        ...difference,
        occurredAt: this.clock.now().toISOString(),
      });
    }
    if (roomAgain) await this.accountStates.refresh();
  }

  private async recordSupplier(accountId: string, report: SupplierQuotaReport): Promise<Findings> {
    const reportedAt = timeOf(report.reportedAt);
    const windows = report.windows.map((window) => {
      if (window.consumed < 0n || (window.allowance ?? 0n) < 0n) throw invalidReport();
      return { ...window, resetsAt: window.resetsAt === null ? null : timeOf(window.resetsAt) };
    });
    const scopes = await this.scopes.required(accountId);
    return inTransaction(this.prisma.client, async (tx) => {
      const found: Findings = { roomAgain: false, differences: [] };
      const definitions = await lockDefinitions(tx, scopes, null);
      const now = this.clock.now();
      const states = new Set(await loadStates(tx, definitions, now));
      // A supplier clock that runs ahead must not make old figures look fresh for longer.
      const asOf = reportedAt < now ? reportedAt : now;
      for (const { key, unit, model, shared, consumed, allowance, resetsAt } of windows) {
        const named = [...states].filter(
          ({ definition: d }) =>
            d.supplierKey === key &&
            d.unit === unit &&
            shared === (d.scope !== 'ACCOUNT') &&
            (model === undefined || d.modelIds.includes(model)),
        );
        // An ambiguous name is not guessed.
        const state = named.length === 1 ? named[0] : undefined;
        let outcome: SupplyQuotaSnapshotOutcome = 'UNMATCHED';
        if (state) {
          states.delete(state);
          const adoption = await this.adopt(
            tx,
            state,
            {
              accountId,
              source: 'SUPPLIER_REPORTED',
              consumed,
              allowance,
              resetsAt,
              asOf,
              operatorUserId: null,
              reason: null,
            },
            now,
          );
          outcome = adoption.outcome;
          found.roomAgain ||= adoption.roomAgain;
          if (adoption.difference) found.differences.push(adoption.difference);
        }
        await tx.supplyQuotaSnapshot.create({
          data: {
            accountId,
            definitionId: state?.definition.id ?? null,
            windowId: state?.row?.id ?? null,
            supplierKey: key,
            unit,
            modelId: model ?? null,
            shared,
            usageSource: 'SUPPLIER_REPORTED',
            allowance,
            consumed,
            resetsAt,
            reportedAt,
            receivedAt: now,
            outcome,
          },
        });
      }
      return found;
    });
  }

  private async recordManual(
    accountId: string,
    report: ManualQuotaReport,
    principal: Principal | null,
  ): Promise<Findings> {
    const asOf = timeOf(report.asOf);
    if (report.consumed < 0n) throw invalidReport();
    if (report.operatorUserId === '' || report.reason.trim() === '') {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        'A confirmation needs an operator and a reason',
      );
    }
    const scopes = await this.scopes.required(accountId);
    return inTransaction(this.prisma.client, async (tx) => {
      const definitions = await lockDefinitions(tx, scopes, null);
      const now = this.clock.now();
      if (asOf > now) throw AppError.badRequest('VALIDATION_ERROR', 'asOf is in the future');
      const [state] = await loadStates(
        tx,
        definitions.filter((d) => d.id === report.definitionId),
        now,
      );
      if (!state) throw AppError.notFound('Quota definition not found for this account');
      const figure: Figure = {
        accountId,
        source: 'MANUALLY_CONFIRMED',
        consumed: report.consumed,
        allowance: null,
        resetsAt: null,
        asOf,
        operatorUserId: report.operatorUserId,
        reason: report.reason,
      };
      const { outcome, roomAgain } = await this.adopt(tx, state, figure, now);
      const { definition } = state;
      const snapshot = await tx.supplyQuotaSnapshot.create({
        data: {
          accountId,
          definitionId: definition.id,
          windowId: state.row?.id ?? null,
          supplierKey: definition.supplierKey,
          unit: definition.unit,
          shared: definition.scope !== 'ACCOUNT',
          usageSource: figure.source,
          consumed: figure.consumed,
          reportedAt: asOf,
          receivedAt: now,
          outcome,
          operatorUserId: figure.operatorUserId,
          reason: figure.reason,
        },
      });
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'supply.quota_confirmed',
          targetType: 'supply_quota_definition',
          targetId: definition.id,
          metadata: {
            accountId,
            snapshotId: snapshot.id,
            consumed: report.consumed.toString(),
            asOf: report.asOf,
            outcome,
            operatorUserId: report.operatorUserId,
            reason: report.reason,
          },
        },
        { transaction: tx },
      );
      return { roomAgain, differences: [] }; // the operator has just seen both figures
    });
  }

  private async adopt(
    tx: Tx,
    state: QuotaState,
    figure: Figure,
    now: Date,
  ): Promise<{
    outcome: SupplyQuotaSnapshotOutcome;
    roomAgain: boolean;
    difference: Findings['differences'][number] | null;
  }> {
    const { asOf } = figure;
    const outdated = { outcome: 'OUTDATED' as const, roomAgain: false, difference: null };
    if (state.lastSyncAt && asOf <= state.lastSyncAt) return outdated;
    if (asOf < state.startsAt && (await startsAtReset(tx, state))) return outdated;

    const { definition } = state;
    const window = await openWindow(tx, state, now);
    const since = await tx.supplyCapacityReservationHold.findMany({
      where: { countedWindowId: window.id, countedAt: { gte: asOf }, consumed: { gt: 0n } },
      select: { consumed: true, usageSource: true },
    });
    const reported = figure.consumed + since.reduce((total, h) => total + (h.consumed ?? 0n), 0n);
    const believed = definition.renews || figure.source === 'MANUALLY_CONFIRMED';
    const adopted = reported >= state.consumed || (since.length === 0 && believed);
    const resulting = adopted ? reported : state.consumed;
    let difference: Findings['differences'][number] | null = null;
    if (reported !== state.consumed) {
      const beyondTolerance = isBeyond(reported, state.consumed, definition.reportToleranceBps);
      const known = beyondTolerance && !adopted && (await toldBefore(tx, window));
      const { id } = await tx.supplyReconciliation.create({
        data: {
          kind: figure.source === 'MANUALLY_CONFIRMED' ? 'MANUAL' : 'SUPPLIER_REPORT',
          definitionId: definition.id,
          windowId: window.id,
          accountId: figure.accountId,
          previousConsumed: state.consumed,
          previousUsageSource: state.usageSource,
          reportedConsumed: reported,
          usageSource: figure.source,
          resultingConsumed: resulting,
          adopted,
          beyondTolerance,
          asOf,
          operatorUserId: figure.operatorUserId,
          reason: figure.reason,
          createdAt: now,
        },
      });
      if (beyondTolerance && !known) {
        difference = { reconciliationId: id, definitionId: definition.id, adopted };
      }
    }
    if (adopted) {
      const source = weakestSource(figure.source, ...since.flatMap((h) => h.usageSource ?? []));
      await replaceConsumed(tx, state, resulting, source, now);
    }

    const allowance = figure.allowance ?? state.allowance;
    const hasRoom =
      state.exhaustedAt !== null && asOf > state.exhaustedAt && figure.consumed < allowance;
    // Only a supplier schedule follows the supplier's reset time; other windows have their own.
    const endsAt =
      definition.windowKind === 'SUPPLIER_SCHEDULE' && figure.resetsAt && figure.resetsAt > now
        ? figure.resetsAt
        : null;
    await tx.supplyQuotaWindow.update({
      where: { id: window.id },
      data: {
        lastSyncAt: asOf,
        ...(figure.allowance === null ? {} : { reportedAllowance: figure.allowance }),
        ...(hasRoom ? { exhaustedAt: null, exhaustedUntil: null } : {}),
        ...(endsAt ? { endsAt } : {}),
      },
    });
    if (endsAt) {
      await tx.supplyQuotaDefinition.update({
        where: { id: definition.id },
        data: { nextResetAt: endsAt, updatedAt: now },
      });
    }
    return { outcome: adopted ? 'ADOPTED' : 'KEPT_HIGHER', roomAgain: hasRoom, difference };
  }
}

/** Further from what MuxAI had counted than this share of it. */
function isBeyond(reported: bigint, counted: bigint, toleranceBps: number): boolean {
  const difference = reported > counted ? reported - counted : counted - reported;
  return difference * 10_000n > counted * BigInt(toleranceBps);
}

/** Whether the report just before this one disagreed as well and changed nothing. */
async function toldBefore(
  tx: Tx,
  { id: windowId, definitionId }: SupplyQuotaWindow,
): Promise<boolean> {
  const last = await tx.supplyQuotaSnapshot.findFirst({
    where: { definitionId, outcome: { in: ['ADOPTED', 'KEPT_HIGHER'] } },
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    select: { receivedAt: true },
  });
  if (!last) return false;
  const same = { windowId, createdAt: last.receivedAt, adopted: false, beyondTolerance: true };
  return (await tx.supplyReconciliation.count({ where: { definitionId, ...same } })) > 0;
}

/** A window that merely began with the first request has no usage of an earlier one to confuse. */
async function startsAtReset(
  tx: Tx,
  { definition, ended, row, startsAt }: QuotaState,
): Promise<boolean> {
  if (definition.windowKind === 'ROLLING') return false;
  if (definition.windowKind !== 'SUPPLIER_SCHEDULE' || ended) return true;
  if (!row) return false;
  return (
    (await tx.supplyQuotaWindow.count({
      where: { definitionId: definition.id, endsAt: startsAt },
    })) > 0
  );
}

function timeOf(value: string): Date {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw invalidReport();
  return at;
}

function invalidReport(): AppError {
  return AppError.badRequest('INVALID_QUOTA_REPORT', 'The quota report is not valid');
}
