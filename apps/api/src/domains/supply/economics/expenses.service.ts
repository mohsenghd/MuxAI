// Operator side of the procurement book: list, record what came after the purchase, reverse.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  formatNanoUsd,
  type AuditPort,
  type Clock,
  type RecordSupplyExpense,
  type SessionPrincipal,
  type SupplyExpenseDto,
  type SupplyExpenseQuery,
} from '@muxai/contracts';
import { recognizedExpense } from '@muxai/billing';
import type { SupplyExpense } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ExpenseBook, isCreditKind } from './expense-book.ts';
import { SupplyDirectoryLookup, unknownReference } from './supply-directory.ts';

type Row = SupplyExpense & { reversal: { id: string } | null };
const withReversal = { reversal: { select: { id: true } } } as const;

@Injectable()
export class ExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: SupplyExpenseQuery) {
    const { accountId, termId, agreementId, kind, from, to, search } = query;
    const contains = search && { contains: search, mode: 'insensitive' as const };
    const rows = await this.prisma.client.supplyExpense.findMany({
      where: {
        ...(accountId ? { accountId } : {}),
        ...(termId ? { termId } : {}),
        ...(agreementId ? { agreementId } : {}),
        ...(kind ? { kind } : {}),
        ...(from || to
          ? {
              paidAt: {
                ...(from ? { gte: new Date(from) } : {}),
                ...(to ? { lt: new Date(to) } : {}),
              },
            }
          : {}),
        AND: [
          afterCursor('createdAt', query.cursor),
          contains ? { OR: [{ reference: contains }, { note: contains }] } : {},
        ],
      },
      include: withReversal,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const names = await this.directory.accountNames(rows.map((row) => row.accountId));
    return toPage(
      rows,
      query.limit,
      (row) => row.createdAt,
      (row) => this.toDto(row, names),
    );
  }

  async record(principal: SessionPrincipal, body: RecordSupplyExpense): Promise<SupplyExpenseDto> {
    const paidAt = new Date(body.paidAt);
    if (paidAt > this.clock.now()) {
      throw AppError.badRequest('VALIDATION_ERROR', 'The payment date is in the future', {
        field: 'paidAt',
      });
    }
    const target = await this.target(body);
    const credit = isCreditKind(body.kind);
    const id = await this.prisma.client.$transaction(async (tx) => {
      const { rows, created } = await this.book.append(tx, [
        {
          ...target,
          kind: body.kind,
          originalAmount: credit ? `-${body.amount}` : body.amount,
          currency: body.currency,
          rateToUsd: body.rateToUsd ?? null,
          paidAt,
          recognition: body.recognition,
          // A prefix of its own: keys of terms and reversals cannot be taken from here.
          idempotencyKey: `expense:${body.idempotencyKey}`,
          reference: body.reference ?? null,
          note: body.note ?? null,
          recordedByUserId: principal.userId,
        },
      ]);
      const [row] = rows;
      if (!row) throw new Error('the expense was not recorded');
      if (created > 0) await this.auditEntry(tx, principal, row, 'supply.expense_recorded');
      return row.id;
    });
    return this.get(id);
  }

  async reverse(
    principal: SessionPrincipal,
    id: string,
    reason: string,
  ): Promise<SupplyExpenseDto> {
    const original = await this.prisma.client.supplyExpense.findUnique({ where: { id } });
    if (!original) throw AppError.notFound('Expense not found');
    if (original.reversalOfId) throw refused('IS_REVERSAL');
    const reversalId = await this.prisma.client.$transaction(async (tx) => {
      const reversal = await this.book.reverse(tx, original, { userId: principal.userId, reason });
      if (!reversal) throw refused('ALREADY_REVERSED');
      await this.auditEntry(tx, principal, reversal, 'supply.expense_reversed');
      return reversal.id;
    });
    return this.get(reversalId);
  }

  /** Account, agreement, term and service period, checked against the inventory and the book. */
  private async target(body: RecordSupplyExpense) {
    const account = body.accountId ? await this.directory.account(body.accountId) : null;
    if (body.accountId && !account) throw unknownReference('accountId');
    if (body.agreementId && !(await this.directory.agreementExists(body.agreementId))) {
      throw unknownReference('agreementId');
    }
    let agreementId = body.agreementId ?? account?.agreementId ?? null;
    let servicePeriod =
      body.servicePeriodStart && body.servicePeriodEnd
        ? { start: new Date(body.servicePeriodStart), end: new Date(body.servicePeriodEnd) }
        : null;
    if (body.termId && account) {
      const recorded = await this.book.term(this.prisma.client, body.termId);
      if (recorded ? recorded.accountId !== account.id : account.currentTermId !== body.termId) {
        throw unknownReference('termId');
      }
      if (!body.agreementId && recorded) agreementId = recorded.agreementId;
      servicePeriod ??=
        recorded?.period ??
        (account.termStartsAt && account.termEndsAt
          ? { start: new Date(account.termStartsAt), end: new Date(account.termEndsAt) }
          : null);
    }
    return {
      accountId: account?.id ?? null,
      agreementId,
      termId: body.termId ?? null,
      servicePeriod,
    };
  }

  private auditEntry(
    transaction: unknown,
    principal: SessionPrincipal,
    row: SupplyExpense,
    action: string,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: null,
        action,
        targetType: 'supply_expense',
        targetId: row.id,
        metadata: {
          kind: row.kind,
          amount: row.amount.toString(),
          originalAmount: row.originalAmount,
          currency: row.currency,
          accountId: row.accountId,
          termId: row.termId,
          agreementId: row.agreementId,
          ...(row.reversalOfId ? { reversalOfId: row.reversalOfId, reason: row.note } : {}),
        },
      },
      { transaction },
    );
  }

  private async get(id: string): Promise<SupplyExpenseDto> {
    const row = await this.prisma.client.supplyExpense.findUniqueOrThrow({
      where: { id },
      include: withReversal,
    });
    return this.toDto(row, await this.directory.accountNames([row.accountId]));
  }

  private toDto(row: Row, names: Map<string, string>): SupplyExpenseDto {
    const blocked = row.reversalOfId ? 'IS_REVERSAL' : row.reversal ? 'ALREADY_REVERSED' : null;
    return {
      id: row.id,
      kind: row.kind,
      originalAmount: row.originalAmount,
      currency: row.currency,
      rateToUsd: row.rateToUsd,
      amount: formatNanoUsd(row.amount),
      paidAt: row.paidAt.toISOString(),
      accountId: row.accountId,
      accountName: row.accountId ? (names.get(row.accountId) ?? null) : null,
      termId: row.termId,
      agreementId: row.agreementId,
      servicePeriodStart: row.servicePeriodStart?.toISOString() ?? null,
      servicePeriodEnd: row.servicePeriodEnd?.toISOString() ?? null,
      recognition: row.recognition,
      recognizedToDate: formatNanoUsd(recognizedExpense([row], this.clock.now())),
      reference: row.reference,
      note: row.note,
      reversalOfId: row.reversalOfId,
      reversedById: row.reversal?.id ?? null,
      recordedByUserId: row.recordedByUserId,
      recordedAt: row.createdAt.toISOString(),
      allowedActions: [
        blocked
          ? { action: 'reverse', allowed: false, disabledReason: { code: blocked } }
          : { action: 'reverse', allowed: true },
      ],
    };
  }
}

const refused = (code: string) =>
  AppError.conflict('SUPPLY_ACTION_REFUSED', 'This expense cannot be reversed', {
    action: 'reverse',
    reason: { code },
  });
