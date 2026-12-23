// SupplyCostPort. Depends on the database only, so inventory and routing can inject it freely.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type {
  EffectiveUnitCosts,
  NanoUsd,
  RecordTermExpensesInput,
  SupplyCostPort,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Tx } from './database.ts';
import { ExpenseBook } from './expense-book.ts';
import { feesOf, planningCostsOf } from './unit-costs.ts';

@Injectable()
export class SupplyCostService implements SupplyCostPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
  ) {}

  /** From the version in force at `at`: the model's own rate, else the account's default. */
  async effectiveUnitCosts(
    accountId: string,
    modelId: string,
    at: Date,
  ): Promise<EffectiveUnitCosts | null> {
    const newest = await this.prisma.client.supplyCostRate.findFirst({
      where: { accountId, validFrom: { lte: at } },
      orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
      select: { versionId: true },
    });
    if (!newest) return null;
    const rows = await this.prisma.client.supplyCostRate.findMany({
      where: { versionId: newest.versionId, OR: [{ modelId }, { modelId: null }] },
    });
    const row = rows.find((r) => r.modelId === modelId) ?? rows[0];
    if (!row) return null;
    return {
      unitCosts: planningCostsOf(row),
      incrementalUnitCosts: feesOf(row),
      costRateId: row.id,
    };
  }

  async recordTermExpenses(
    input: RecordTermExpensesInput,
    options: { transaction: unknown },
  ): Promise<{ expenseIds: string[]; landedCost: NanoUsd }> {
    const tx = options.transaction as Tx;
    if (input.lines.some((line) => line.kind === 'INCREMENTAL_USAGE')) {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        'A usage fee is not a fixed expense of a term',
        {
          field: 'kind',
        },
      );
    }
    const servicePeriod = {
      start: new Date(input.servicePeriodStart),
      end: new Date(input.servicePeriodEnd),
    };
    // A cost the operator left at zero is not a payment.
    const lines = input.lines.filter((line) => !/^-?0+(\.0+)?$/.test(line.originalAmount));
    const { rows } = await this.book.append(
      tx,
      lines.map((line) => ({
        kind: line.kind,
        originalAmount: line.originalAmount,
        currency: line.currency,
        rateToUsd: line.rateToUsd,
        paidAt: new Date(line.paidAt),
        accountId: input.accountId,
        termId: input.termId,
        agreementId: input.agreementId,
        servicePeriod,
        recognition: line.recognition,
        idempotencyKey: line.idempotencyKey,
        reference: line.reference ?? null,
        note: line.note ?? null,
        recordedByUserId: input.recordedByUserId,
      })),
    );
    const landed = await this.book.landedCosts(tx, [input.termId]);
    return { expenseIds: rows.map((row) => row.id), landedCost: landed.get(input.termId) ?? 0n };
  }

  termLandedCosts(termIds: readonly string[]): Promise<Map<string, NanoUsd>> {
    return this.book.landedCosts(this.prisma.client, termIds);
  }
}
