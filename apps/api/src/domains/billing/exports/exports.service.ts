// Streamed CSV exports. The audience decides the workspace filter and the columns: a reseller
// never sees who used what, API keys, request IDs or bank references; costs are operator-only.
import { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type AuditPort,
  type Clock,
  type DirectoryPort,
  type ExportKind,
  type SessionPrincipal,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { NEWEST_FIRST } from '../database.ts';
import type { PostedTransaction } from '../ledger/ledger.service.ts';
import { WITH_PLAN, type PaymentRow } from '../payments/payment-issue.ts';
import { toPaymentDto } from '../payments/payments.service.ts';
import { WITH_HOLD, type UsageWithHold } from '../reports/holds.service.ts';
import { toTransactionDto, toUsageDto } from '../reports/wallet-reports.service.ts';
import { csvChunks, type Column } from './csv.ts';

/** Ascending trust: each audience also sees the columns of the ones before it. */
type Audience = 'reseller' | 'workspace' | 'operator';
const RANK: Record<Audience, number> = { reseller: 0, workspace: 1, operator: 2 };

interface ExportColumn<Row> extends Column<Row> {
  /** Lowest audience that sees the column. Default: everybody. */
  from?: Audience;
}

export interface ExportRange {
  from?: Date | undefined;
  to?: Date | undefined;
}

export interface CsvFile {
  fileName: string;
  contentType: string;
  body: Readable;
}

interface Position {
  createdAt: Date;
  id: string;
}

const BATCH = 500;

@Injectable()
export class ExportsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  forWorkspace(principal: SessionPrincipal, kind: ExportKind, range: ExportRange) {
    return this.build(principal, 'workspace', kind, principal.workspaceId, range);
  }

  forOperator(
    operator: SessionPrincipal,
    kind: ExportKind,
    range: ExportRange,
    workspaceId: string | null,
  ) {
    return this.build(operator, 'operator', kind, workspaceId, range);
  }

  /** Same answer for "does not exist" and "not yours". */
  async forReseller(
    principal: SessionPrincipal,
    customerId: string,
    kind: ExportKind,
    range: ExportRange,
  ) {
    const customers = await this.directory.listResellerCustomers(principal.workspaceId);
    if (!customers.some((customer) => customer.id === customerId)) {
      throw AppError.notFound('Customer not found');
    }
    return this.build(principal, 'reseller', kind, customerId, range);
  }

  /** A report as a file. The rows were already limited to what the caller may see. */
  async ofReport<Row>(
    principal: SessionPrincipal,
    name: string,
    report: { from: string; to: string; rows: Row[] },
    columns: Column<Row>[],
    workspaceId: string | null = principal.workspaceId,
  ): Promise<CsvFile> {
    const { from, to, rows } = report;
    await this.recordExport(principal, workspaceId, name, { report: true, from, to });
    async function* once() {
      yield rows;
    }
    return csvFile(name, new Date(to), csvChunks(columns, once()));
  }

  private recordExport(
    principal: SessionPrincipal,
    workspaceId: string | null,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record({
      principal,
      workspaceId,
      action: 'billing.exported',
      targetType: 'export',
      targetId,
      metadata,
    });
  }

  private async build(
    principal: SessionPrincipal,
    audience: Audience,
    kind: ExportKind,
    workspaceId: string | null,
    range: ExportRange,
  ): Promise<CsvFile> {
    const to = range.to ?? this.clock.now();
    // Money leaves the platform's control here, so the export itself is on record first.
    await this.recordExport(principal, workspaceId, kind, {
      audience,
      from: range.from?.toISOString() ?? null,
      to: to.toISOString(),
    });
    const visible = <Row>(columns: ExportColumn<Row>[]) =>
      columns.filter((column) => RANK[audience] >= RANK[column.from ?? 'reseller']);
    const createdAt = { ...(range.from ? { gte: range.from } : {}), lt: to };
    const { client } = this.prisma;
    const page = { orderBy: NEWEST_FIRST, take: BATCH };

    let chunks: AsyncGenerator<string>;
    if (kind === 'usage') {
      const where = { createdAt, ...(workspaceId ? { workspaceId } : {}) };
      chunks = csvChunks(
        visible(USAGE),
        batches((after) =>
          client.usageRecord.findMany({
            where: { AND: [where, after] },
            include: WITH_HOLD,
            ...page,
          }),
        ),
      );
    } else if (kind === 'payments') {
      const where = { createdAt, ...(workspaceId ? { workspaceId } : {}) };
      chunks = csvChunks(
        visible(PAYMENTS),
        batches((after) =>
          client.payment.findMany({
            where: { AND: [where, after] },
            include: WITH_PLAN,
            ...page,
          }),
        ),
      );
    } else {
      const mine = workspaceId
        ? { OR: [{ workspaceId }, { counterpartyWorkspaceId: workspaceId }] }
        : {};
      chunks = csvChunks(
        visible(transactionColumns(workspaceId)),
        batches((after) =>
          client.ledgerTransaction.findMany({
            where: { AND: [{ createdAt, type: { not: 'REVENUE_RECOGNITION' } }, mine, after] },
            include: { legs: true },
            ...page,
          }),
        ),
      );
    }
    return csvFile(kind, to, chunks);
  }
}

const csvFile = (name: string, to: Date, chunks: AsyncGenerator<string>): CsvFile => ({
  fileName: `muxai-${name}-${to.toISOString().slice(0, 10)}.csv`,
  contentType: 'text/csv; charset=utf-8',
  body: Readable.from(chunks, { objectMode: false }),
});

/** Keyset batches: stable while new rows arrive, and never holds a long transaction. */
async function* batches<Row extends Position>(
  load: (after: object) => Promise<Row[]>,
): AsyncGenerator<Row[]> {
  let after: object = {};
  for (;;) {
    const rows = await load(after);
    if (rows.length > 0) yield rows;
    const last = rows.at(-1);
    if (rows.length < BATCH || !last) return;
    const { createdAt, id } = last;
    after = { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
  }
}

const usd = (amount: bigint | null) => (amount === null ? null : formatNanoUsd(amount));

const USAGE: ExportColumn<UsageWithHold>[] = [
  { header: 'created_at', value: (r) => r.createdAt.toISOString() },
  { header: 'workspace_id', from: 'operator', text: true, value: (r) => r.workspaceId },
  { header: 'request_id', from: 'workspace', text: true, value: (r) => r.requestId },
  { header: 'model', text: true, value: (r) => r.modelId },
  { header: 'funding', value: (r) => toUsageDto(r).funding },
  { header: 'surface', from: 'workspace', text: true, value: (r) => r.surface },
  { header: 'user_id', from: 'workspace', text: true, value: (r) => r.userId },
  { header: 'api_key_id', from: 'workspace', text: true, value: (r) => r.apiKeyId },
  { header: 'outcome', value: (r) => toUsageDto(r).outcome },
  { header: 'input_tokens', value: (r) => r.inputTokens.toString() },
  { header: 'cached_input_tokens', value: (r) => r.cachedInputTokens.toString() },
  { header: 'output_tokens', value: (r) => r.outputTokens.toString() },
  { header: 'reasoning_tokens', value: (r) => r.reasoningTokens.toString() },
  { header: 'charged_usd', value: (r) => usd(r.charged) },
  { header: 'refunded_usd', value: (r) => usd(r.refunded) },
  { header: 'discount_bps', value: (r) => r.discountBps },
  { header: 'reviewed', from: 'workspace', value: (r) => String(toUsageDto(r).reviewed) },
  { header: 'held_usd', from: 'workspace', value: (r) => toUsageDto(r).hold?.amount ?? null },
  { header: 'held_reason', from: 'workspace', value: (r) => toUsageDto(r).hold?.reason ?? null },
  { header: 'written_off_usd', from: 'operator', value: (r) => usd(r.writtenOff) },
  { header: 'supplier_cost_usd', from: 'operator', value: (r) => usd(r.supplierCost) },
];

const PAYMENTS: ExportColumn<PaymentRow>[] = [
  { header: 'created_at', value: (r) => r.createdAt.toISOString() },
  { header: 'workspace_id', from: 'operator', text: true, value: (r) => r.workspaceId },
  { header: 'invoice_number', value: (r) => toPaymentDto(r).invoiceNumber },
  { header: 'purpose', value: (r) => r.purpose },
  { header: 'plan', text: true, value: (r) => r.planVersion?.name ?? null },
  { header: 'status', value: (r) => r.status },
  { header: 'amount_toman', value: (r) => r.amountToman.toString() },
  { header: 'tax_toman', value: (r) => r.taxToman.toString() },
  { header: 'total_toman', value: (r) => r.totalToman.toString() },
  { header: 'toman_per_usd', value: (r) => r.tomanPerUsd.toString() },
  { header: 'value_usd', value: (r) => toPaymentDto(r).valueUsd },
  { header: 'wallet_credit_usd', value: (r) => toPaymentDto(r).creditUsd },
  { header: 'bank_reference', from: 'workspace', text: true, value: (r) => r.bankReference },
  { header: 'submitted_at', value: (r) => r.submittedAt?.toISOString() ?? null },
  { header: 'decided_at', value: (r) => r.decidedAt?.toISOString() ?? null },
  { header: 'rejection_reason', from: 'workspace', text: true, value: (r) => r.rejectionReason },
];

/** Amounts are changes of one wallet: the filtered workspace, else the transaction's own. */
function transactionColumns(viewer: string | null): ExportColumn<PostedTransaction>[] {
  const view = (row: PostedTransaction) => toTransactionDto(row, viewer ?? row.workspaceId ?? '');
  return [
    { header: 'created_at', value: (r) => r.createdAt.toISOString() },
    { header: 'transaction_id', text: true, value: (r) => r.id },
    { header: 'workspace_id', from: 'operator', text: true, value: (r) => r.workspaceId },
    {
      header: 'counterparty_workspace_id',
      from: 'operator',
      text: true,
      value: (r) => r.counterpartyWorkspaceId,
    },
    { header: 'type', value: (r) => view(r).type },
    { header: 'available_change_usd', value: (r) => view(r).availableDelta },
    { header: 'reserved_change_usd', value: (r) => view(r).reservedDelta },
    { header: 'original_amount', value: (r) => view(r).original?.amount ?? null },
    { header: 'original_currency', value: (r) => view(r).original?.currency ?? null },
    { header: 'toman_per_usd', value: (r) => view(r).original?.tomanPerUsd ?? null },
    {
      header: 'external_reference',
      from: 'workspace',
      text: true,
      value: (r) => r.externalReference,
    },
    { header: 'request_id', from: 'workspace', text: true, value: (r) => r.relatedRequestId },
    { header: 'note', from: 'workspace', text: true, value: (r) => r.note },
  ];
}
