// Paid service periods. A term and its fixed expenses are written in one transaction, once.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  formatNanoUsd,
  SUPPLY_COST_PORT,
  type CreateSupplyRenewal,
  type CreateSupplyTerm,
  type NanoUsd,
  type Principal,
  type SupplyCostPort,
  type SupplyExpenseKind,
  type SupplyTermDto,
  type TermExpenseLine,
} from '@muxai/contracts';
import type { SupplyTerm } from '@muxai/database';
import { bundleProviders, renewalRefusal } from './connection-facts.ts';
import { ExpiryService } from './expiry.service.ts';
import { lockAccount } from './lifecycle.service.ts';
import { InventoryWork, operatorId, refused, requirePort, type Work } from './support.ts';

@Injectable()
export class TermsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly expiry: ExpiryService,
    @Optional() @Inject(SUPPLY_COST_PORT) private readonly costs?: SupplyCostPort,
  ) {}

  async list(accountId: string): Promise<SupplyTermDto[]> {
    const db = this.work.db;
    if (!(await db.supplyAccount.findUnique({ where: { id: accountId }, select: { id: true } })))
      throw AppError.notFound();
    const rows = await db.supplyTerm.findMany({
      where: { accountId },
      orderBy: { sequence: 'desc' },
    });
    return this.toDtos(rows);
  }

  /** With the cost as corrected since; `null` while the economics area is not there. */
  async toDtos(rows: SupplyTerm[]): Promise<SupplyTermDto[]> {
    const current = await this.costs?.termLandedCosts(rows.map((row) => row.id));
    return rows.map((row) => toDto(row, current ? (current.get(row.id) ?? 0n) : null));
  }

  async create(
    principal: Principal,
    accountId: string,
    input: CreateSupplyTerm,
  ): Promise<SupplyTermDto> {
    return this.work.run(principal, (work) => this.createIn(work, principal, accountId, input));
  }

  /** Records a renewal an operator has paid: the next term, by default right after the last one. */
  async renew(
    principal: Principal,
    accountId: string,
    input: CreateSupplyRenewal,
  ): Promise<SupplyTermDto> {
    return this.work.run(principal, async (work) => {
      await lockAccount(work.tx, accountId);
      const { providerId } = await work.tx.supplyAccount.findUniqueOrThrow({
        where: { id: accountId },
        select: { providerId: true },
      });
      const [bundle] = await bundleProviders(work.tx, [providerId]);
      const refusal = renewalRefusal(bundle ? { commercialMode: 'BUNDLE' } : null);
      if (refusal) throw refused('renew', refusal);
      const last = await work.tx.supplyTerm.findFirst({
        where: { accountId },
        orderBy: { endsAt: 'desc' },
      });
      if (!last)
        throw AppError.conflict('NO_PREVIOUS_TERM', 'Record the purchase before a renewal.');
      const startsAt = input.startsAt ?? last.endsAt.toISOString();
      if (new Date(startsAt) < last.endsAt)
        throw AppError.conflict('TERM_OVERLAP', 'The period overlaps an existing term.', {
          termId: last.id,
        });
      return this.createIn(work, principal, accountId, { ...input, startsAt });
    });
  }

  /** The term and its expenses inside the caller's transaction. */
  async createIn(
    work: Work,
    principal: Principal,
    accountId: string,
    input: CreateSupplyTerm,
  ): Promise<SupplyTermDto> {
    const costs = requirePort(this.costs, 'SupplyCostPort');
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    const purchasedAt = new Date(input.purchasedAt);
    if (endsAt <= startsAt) throw invalid('endsAt', 'The end must be after the start.');
    if (purchasedAt > this.work.now())
      throw invalid('purchasedAt', 'The purchase must not be in the future.');
    const userId = operatorId(principal);
    const { tx, note } = work;
    if ((await lockAccount(tx, accountId)) === 'ARCHIVED')
      throw refused('add_term', { code: 'ACCOUNT_ARCHIVED' });
    const account = await tx.supplyAccount.findUniqueOrThrow({ where: { id: accountId } });
    const terms = await tx.supplyTerm.findMany({ where: { accountId } });
    const isBundle = (await bundleProviders(tx, [account.providerId])).size > 0;
    const clash = terms.find((term) => term.startsAt < endsAt && startsAt < term.endsAt);
    if (clash)
      throw AppError.conflict('TERM_OVERLAP', 'The period overlaps an existing term.', {
        termId: clash.id,
      });

    const id = randomUUID();
    const sequence = Math.max(0, ...terms.map((term) => term.sequence)) + 1;
    const { landedCost } = await costs.recordTermExpenses(
      {
        accountId,
        agreementId: account.agreementId,
        termId: id,
        servicePeriodStart: startsAt.toISOString(),
        servicePeriodEnd: endsAt.toISOString(),
        lines: expenseLines(id, sequence === 1 || isBundle ? 'PURCHASE' : 'RENEWAL', input),
        recordedByUserId: userId,
      },
      { transaction: tx },
    );
    const row = await tx.supplyTerm.create({
      data: {
        id,
        accountId,
        agreementId: account.agreementId,
        sequence,
        startsAt,
        endsAt,
        purchasedAt,
        currency: input.currency,
        rateToUsd: input.rateToUsd ?? '1',
        price: input.price,
        procurementTax: input.procurementTax,
        initialVerification: input.initialVerification,
        repeatedVerification: input.repeatedVerification,
        otherCosts: input.otherCosts,
        landedCost,
        reference: input.reference ?? null,
        note: input.note ?? null,
        createdByUserId: userId,
        createdAt: this.work.now(),
      },
    });
    await note('supply.term.recorded', 'supply_account', accountId, {
      termId: id,
      sequence,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      landedCostUsd: formatNanoUsd(landedCost),
    });
    await this.expiry.applyIn(work, accountId);
    return toDto(row, landedCost);
  }
}

/** Zero amounts are no expense. Keys: `term:<id>:<kind>[:n]`. */
function expenseLines(
  termId: string,
  kind: 'PURCHASE' | 'RENEWAL',
  input: CreateSupplyTerm,
): TermExpenseLine[] {
  const line = (kind: SupplyExpenseKind, originalAmount: string, suffix = ''): TermExpenseLine[] =>
    /[1-9]/.test(originalAmount)
      ? [
          {
            kind,
            originalAmount,
            currency: input.currency,
            rateToUsd: input.rateToUsd ?? null,
            paidAt: new Date(input.purchasedAt).toISOString(),
            recognition: 'STRAIGHT_LINE',
            idempotencyKey: `term:${termId}:${kind}${suffix}`,
            ...(input.reference ? { reference: input.reference } : {}),
          },
        ]
      : [];
  return [
    ...line(kind, input.price),
    ...line('PROCUREMENT_TAX', input.procurementTax),
    ...line('VERIFICATION', input.initialVerification, ':1'),
    ...line('VERIFICATION', input.repeatedVerification, ':2'),
    ...line('OTHER_FEE', input.otherCosts),
  ];
}

function invalid(field: string, message: string): AppError {
  return AppError.badRequest('INVALID_PERIOD', message, { field });
}

function toDto(row: SupplyTerm, currentLandedCost: NanoUsd | null): SupplyTermDto {
  return {
    id: row.id,
    accountId: row.accountId,
    agreementId: row.agreementId,
    sequence: row.sequence,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    purchasedAt: row.purchasedAt.toISOString(),
    currency: row.currency,
    rateToUsd: row.rateToUsd.toFixed(),
    price: row.price.toFixed(),
    procurementTax: row.procurementTax.toFixed(),
    initialVerification: row.initialVerification.toFixed(),
    repeatedVerification: row.repeatedVerification.toFixed(),
    otherCosts: row.otherCosts.toFixed(),
    landedCost: formatNanoUsd(row.landedCost),
    currentLandedCost: currentLandedCost === null ? null : formatNanoUsd(currentLandedCost),
    reference: row.reference,
    note: row.note,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
  };
}
