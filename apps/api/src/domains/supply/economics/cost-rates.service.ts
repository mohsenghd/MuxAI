// Planning rates of fixed-price capacity: immutable versions computed from the recorded cost.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  formatNanoUsd,
  type AuditPort,
  type Clock,
  type CreateSupplyCostRate,
  type QuotaUnit,
  type SessionPrincipal,
  type SupplyCostRateDto,
  type SupplyCostRateQuery,
  type UnitPrices,
} from '@muxai/contracts';
import { planningUnitCosts } from '@muxai/billing';
import { Prisma, type SupplyCostRate } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Reader, Tx } from './database.ts';
import { ExpenseBook, lockForEntry } from './expense-book.ts';
import { MarginBreachesService } from './margin-breaches.service.ts';
import { SupplyDirectoryLookup, unknownReference } from './supply-directory.ts';
import { TermRatesService } from './term-rates.service.ts';
import {
  feeColumns,
  feesOf,
  formatUnitCosts,
  MAX_UNIT_COST,
  overflowColumns,
  overflowCostsOf,
  parseUnitCosts,
  planningCostsOf,
} from './unit-costs.ts';

const NO_FEES: UnitPrices = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

@Injectable()
export class CostRatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    private readonly breaches: MarginBreachesService,
    private readonly termRates: TermRatesService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: SupplyCostRateQuery) {
    const { accountId, modelId } = query;
    const current = await this.versionsInForce(accountId ? [accountId] : null);
    const rows = await this.prisma.client.supplyCostRate.findMany({
      where: {
        ...(accountId ? { accountId } : {}),
        ...(query.current ? { versionId: { in: [...current] } } : {}),
        AND: [
          afterCursor('createdAt', query.cursor),
          modelId ? { OR: [{ modelId }, { modelId: null }] } : {},
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(
      rows,
      query.limit,
      (row) => row.createdAt,
      (row) => toDto(row, current),
    );
  }

  async create(
    principal: SessionPrincipal,
    body: CreateSupplyCostRate,
  ): Promise<SupplyCostRateDto[]> {
    const { accountId, termId, allowanceUnit, targetUtilizationBps } = body;
    const stated = body.validFrom ? new Date(body.validFrom) : null;
    if (stated && stated < this.clock.now()) {
      throw AppError.badRequest('VALIDATION_ERROR', 'A rate cannot start in the past', {
        field: 'validFrom',
      });
    }
    if (!(await this.directory.account(accountId))) throw unknownReference('accountId');
    const allowance = BigInt(body.allowance);
    const fees = body.incrementalUnitCosts ? parseUnitCosts(body.incrementalUnitCosts) : NO_FEES;
    const overflow = body.overflowUnitCosts ? parseUnitCosts(body.overflowUnitCosts) : null;
    const versionId = randomUUID();

    const replaced = await this.prisma.client.$transaction(async (tx) => {
      // A term being recorded publishes rates too: one after the other, and the later one is newer.
      await lockForEntry(tx, [accountId]);
      const now = this.clock.now();
      const term = await this.book.term(tx, termId);
      if (term?.accountId !== accountId) throw unknownReference('termId');
      const { start } = term.period;
      // A rate belongs to its term, so it does not count before that begins.
      if (stated && stated < start) {
        throw AppError.badRequest('VALIDATION_ERROR', 'A rate cannot start before its term', {
          field: 'validFrom',
          termStartsAt: start.toISOString(),
        });
      }
      const earliest = start > now ? start : now;
      const validFrom = stated && stated > earliest ? stated : earliest;
      const other = await this.pricedTermAt(tx, accountId, validFrom);
      if (other && other.id !== termId) {
        throw AppError.badRequest(
          'VALIDATION_ERROR',
          'Another term covers the moment this rate would start: publish the rate for that term',
          {
            field: stated?.getTime() === validFrom.getTime() ? 'validFrom' : 'termId',
            termId: other.id,
            termStartsAt: other.startsAt.toISOString(),
          },
        );
      }
      const [before = null] = await this.versionsInForce([accountId], validFrom, tx);
      const landedCost = (await this.book.landedCosts(tx, [termId])).get(termId) ?? 0n;
      // A rate of zero would make the capacity look free to the margin guard.
      if (landedCost <= 0n) {
        throw AppError.badRequest('TERM_HAS_NO_COST', 'The term has no recorded cost to plan with');
      }
      const computed = planningUnitCosts(
        { landedCost, allowance, targetUtilizationBps },
        allowanceUnit,
      );
      const row = (
        modelId: string | null,
        own?: UnitPrices,
        ownFees?: UnitPrices,
        ownOverflow?: UnitPrices,
      ) => {
        const costs = own ?? computed;
        if (!costs) {
          throw AppError.badRequest(
            'ALLOWANCE_UNIT_NEEDS_RATES',
            'No rate follows from this unit: state the unit costs of every model',
          );
        }
        if (Object.values(costs).some((cost) => cost > MAX_UNIT_COST)) {
          throw AppError.badRequest('VALIDATION_ERROR', 'The allowance is too small for the cost', {
            field: 'allowance',
          });
        }
        return {
          versionId,
          accountId,
          modelId,
          ...costs,
          ...feeColumns(ownFees ?? fees),
          ...overflowColumns(ownOverflow ?? overflow),
          overridden: own !== undefined,
          termId,
          landedCost,
          allowance,
          allowanceUnit,
          targetUtilizationBps,
          validFrom,
          note: body.note ?? null,
          createdByUserId: principal.userId,
          createdAt: now,
        } satisfies Prisma.SupplyCostRateCreateManyInput;
      };
      await tx.supplyCostRate.createMany({
        data: [
          ...(body.allModels ? [row(null)] : []),
          ...body.models.map((model) =>
            row(
              model.modelId,
              model.unitCosts && parseUnitCosts(model.unitCosts),
              model.incrementalUnitCosts && parseUnitCosts(model.incrementalUnitCosts),
              model.overflowUnitCosts && parseUnitCosts(model.overflowUnitCosts),
            ),
          ),
        ],
      });
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'supply.cost_rate_created',
          targetType: 'supply_account',
          targetId: accountId,
          metadata: {
            versionId,
            termId,
            landedCost: landedCost.toString(),
            allowance: body.allowance,
            allowanceUnit,
            targetUtilizationBps,
            validFrom: validFrom.toISOString(),
            models: body.models.map((model) => model.modelId),
          },
        },
        { transaction: tx },
      );
      await this.termRates.followLater(tx, {
        accountId,
        termId,
        from: validFrom,
        now,
        recordedByUserId: principal.userId,
      });
      return before;
    });
    await this.breaches.announce(accountId, versionId, replaced);
    const [rows, current] = await Promise.all([
      this.prisma.client.supplyCostRate.findMany({
        where: { versionId },
        orderBy: { sequence: 'asc' },
      }),
      this.versionsInForce([accountId]),
    ]);
    return rows.map((row) => toDto(row, current));
  }

  /** The term that covers the moment, unless it has no recorded cost to compute a rate from. */
  private async pricedTermAt(tx: Tx, accountId: string, at: Date) {
    const term = await tx.supplyTerm.findFirst({
      where: { accountId, startsAt: { lte: at }, endsAt: { gt: at } },
      select: { id: true, startsAt: true },
    });
    if (!term) return null;
    const cost = (await this.book.landedCosts(tx, [term.id])).get(term.id) ?? 0n;
    return cost > 0n ? term : null;
  }

  /** The version in force of each account; the same rule as `effectiveUnitCosts`. */
  private async versionsInForce(
    accountIds: string[] | null,
    at = this.clock.now(),
    db: Reader = this.prisma.client,
  ): Promise<Set<string>> {
    const only = accountIds ? Prisma.sql`AND account_id = ANY(${accountIds})` : Prisma.empty;
    const rows = await db.$queryRaw<{ versionId: string }[]>`
      SELECT DISTINCT ON (account_id) version_id AS "versionId"
      FROM supply_cost_rates WHERE valid_from <= ${at} ${only}
      ORDER BY account_id, valid_from DESC, sequence DESC`;
    return new Set(rows.map((row) => row.versionId));
  }
}

function toDto(row: SupplyCostRate, current: Set<string>): SupplyCostRateDto {
  const overflow = overflowCostsOf(row);
  return {
    id: row.id,
    versionId: row.versionId,
    accountId: row.accountId,
    modelId: row.modelId,
    unitCosts: formatUnitCosts(planningCostsOf(row)),
    incrementalUnitCosts: formatUnitCosts(feesOf(row)),
    overflowUnitCosts: overflow && formatUnitCosts(overflow),
    overridden: row.overridden,
    inputs: {
      termId: row.termId,
      landedCost: formatNanoUsd(row.landedCost),
      allowance: row.allowance.toString(),
      allowanceUnit: row.allowanceUnit as QuotaUnit,
      targetUtilizationBps: row.targetUtilizationBps,
    },
    validFrom: row.validFrom.toISOString(),
    current: current.has(row.versionId),
    note: row.note,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
  };
}
