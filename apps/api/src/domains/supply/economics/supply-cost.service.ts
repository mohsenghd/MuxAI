// SupplyCostPort. Asks no other supply area while it is built, so inventory and routing can inject it freely.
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
import { TermRatesService } from './term-rates.service.ts';
import { feesOf, overflowCostsOf, planningCostsOf, type RateColumns } from './unit-costs.ts';

@Injectable()
export class SupplyCostService implements SupplyCostPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly rates: TermRatesService,
  ) {}

  async effectiveUnitCosts(
    accountId: string,
    modelId: string,
    at: Date,
  ): Promise<EffectiveUnitCosts | null> {
    return (await this.effectiveUnitCostsOf([accountId], modelId, at)).get(accountId) ?? null;
  }

  /**
   * The cost of one model on every candidate account, in one query. From the version in force at
   * `at`: the model's own rate, else the account's default. An account without an entry has no rate.
   */
  async effectiveUnitCostsOf(
    accountIds: readonly string[],
    modelId: string,
    at: Date,
  ): Promise<Map<string, EffectiveUnitCosts>> {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.client.$queryRaw<
      (RateColumns & { accountId: string; id: string })[]
    >`
      SELECT account.id AS "accountId", rate.id, rate.input, rate.cached_input AS "cachedInput",
             rate.cache_write AS "cacheWrite", rate.output, rate.per_image AS "perImage",
             rate.per_audio_second AS "perAudioSecond", rate.per_video_second AS "perVideoSecond",
             rate.per_request AS "perRequest", rate.fee_input AS "feeInput",
             rate.fee_cached_input AS "feeCachedInput", rate.fee_cache_write AS "feeCacheWrite",
             rate.fee_output AS "feeOutput", rate.fee_per_image AS "feePerImage",
             rate.fee_per_audio_second AS "feePerAudioSecond",
             rate.fee_per_video_second AS "feePerVideoSecond", rate.fee_per_request AS "feePerRequest",
             rate.overflow_input AS "overflowInput",
             rate.overflow_cached_input AS "overflowCachedInput",
             rate.overflow_cache_write AS "overflowCacheWrite",
             rate.overflow_output AS "overflowOutput", rate.overflow_per_image AS "overflowPerImage",
             rate.overflow_per_audio_second AS "overflowPerAudioSecond",
             rate.overflow_per_video_second AS "overflowPerVideoSecond",
             rate.overflow_per_request AS "overflowPerRequest"
        FROM unnest(${ids}::text[]) AS account(id)
       CROSS JOIN LATERAL (
         SELECT version_id FROM supply_cost_rates
          WHERE account_id = account.id AND valid_from <= ${at}
          ORDER BY valid_from DESC, sequence DESC LIMIT 1
       ) newest
       CROSS JOIN LATERAL (
         SELECT * FROM supply_cost_rates
          WHERE version_id = newest.version_id AND (model_id = ${modelId} OR model_id IS NULL)
          ORDER BY model_id NULLS LAST LIMIT 1
       ) rate`;
    return new Map(
      rows.map((row) => {
        const overflowUnitCosts = overflowCostsOf(row);
        return [
          row.accountId,
          {
            unitCosts: planningCostsOf(row),
            incrementalUnitCosts: feesOf(row),
            costRateId: row.id,
            ...(overflowUnitCosts ? { overflowUnitCosts } : {}),
          },
        ];
      }),
    );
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
    const { rows, created } = await this.book.append(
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
    const landedCost = landed.get(input.termId) ?? 0n;
    const { accountId, termId, recordedByUserId } = input;
    await this.rates.follow(tx, {
      accountId,
      termId,
      ...servicePeriod,
      landedCost,
      recordedByUserId,
      repeated: lines.length > 0 && created === 0,
    });
    return { expenseIds: rows.map((row) => row.id), landedCost };
  }

  termLandedCosts(termIds: readonly string[]): Promise<Map<string, NanoUsd>> {
    return this.book.landedCosts(this.prisma.client, termIds);
  }
}
