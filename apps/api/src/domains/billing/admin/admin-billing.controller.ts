import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  adminTransactionsQuerySchema,
  CLOCK,
  createAdjustmentRequestSchema,
  createGrantRequestSchema,
  createReversalRequestSchema,
  financialReportQuerySchema,
  financialSummaryQuerySchema,
  formatNanoUsd,
  pageQuerySchema,
  parseNanoUsd,
  refundRequestSchema,
  resolveHoldRequestSchema,
  resolveUsageRequestSchema,
  updateBillingSettingsRequestSchema,
  type AdminTransactionsQuery,
  type BillingSettingsDto,
  type Clock,
  type CreateAdjustmentRequest,
  type CreateGrantRequest,
  type CreateReversalRequest,
  type FinancialReportQuery,
  type FinancialSummaryQuery,
  type PageQuery,
  type Principal,
  type RefundRequest,
  type ResolvedDto,
  type ResolveHoldRequest,
  type ResolveUsageRequest,
  type UpdateBillingSettingsRequest,
} from '@muxai/contracts';
import type { BillingSettings } from '@muxai/database';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ReservationsService, type Resolved } from '../charging/reservations.service.ts';
import { CorrectionsService } from '../corrections/corrections.service.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { WalletClosingService } from '../ledger/wallet-closing.service.ts';
import type { FastifyReply } from 'fastify';
import { sendFile } from '../../../common/downloads/send-file.ts';
import { ExportsService } from '../exports/exports.service.ts';
import { datesOf } from '../reports/range.ts';
import { FINANCIAL_COLUMNS, FinancialReportService } from '../reports/financial-report.service.ts';
import { FinancialSummaryService } from '../reports/financial-summary.service.ts';
import {
  BillingSettingsService,
  exchangeRateState,
  invoiceParties,
  type BillingSettingsPatch,
} from '../settings.service.ts';
import { AdminBillingService } from './admin-billing.service.ts';

/** Settings that neither move money nor change what somebody owes. */
const HARMLESS = new Set(['alerts', 'seller', 'reservationTtlSeconds']);
/** The bank account customers pay into, the exchange rate, the tax and the default margin. */
const changesTerms = (body: unknown): boolean =>
  typeof body !== 'object' || body === null || Object.keys(body).some((key) => !HARMLESS.has(key));

@RequireOperator()
@Controller('api/admin/billing')
export class AdminBillingController {
  constructor(
    private readonly admin: AdminBillingService,
    private readonly credits: CreditService,
    private readonly corrections: CorrectionsService,
    private readonly reservations: ReservationsService,
    private readonly summary: FinancialSummaryService,
    private readonly report: FinancialReportService,
    private readonly exports: ExportsService,
    private readonly closing: WalletClosingService,
    private readonly settings: BillingSettingsService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('settings')
  async getSettings() {
    return { data: toSettingsDto(await this.settings.get(), this.clock.now()) };
  }

  @RequireSecondFactor(changesTerms)
  @Patch('settings')
  async updateSettings(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(updateBillingSettingsRequestSchema))
    body: UpdateBillingSettingsRequest,
  ) {
    const { tomanPerUsd, confirmExchangeRate, exchangeRate, alerts, seller, payee, ...patch } =
      body;
    const changes: BillingSettingsPatch = {
      ...patch,
      ...defined({
        exchangeValidHours: exchangeRate?.validHours,
        exchangeNoticeHours: exchangeRate?.noticeHours,
        walletAlertPercents: alerts?.walletUsedPercents,
        budgetAlertPercents: alerts?.budgetUsedPercents,
        marginWarningBps: alerts?.marginWarningBps,
      }),
      ...(tomanPerUsd === undefined ? {} : { tomanPerUsd: BigInt(tomanPerUsd) }),
      ...prefixed('seller', seller),
      ...prefixed('payee', payee),
    };
    const updated = await this.settings.update(asSession(principal), changes, {
      confirmRate: confirmExchangeRate === true,
    });
    return { data: toSettingsDto(updated, this.clock.now()) };
  }

  @Get('wallets/:workspaceId')
  async wallet(@Param('workspaceId') workspaceId: string) {
    return { data: await this.admin.wallet(workspaceId) };
  }

  @Get('closed-wallets')
  async closedWallets() {
    return { data: await this.closing.withCredit() };
  }

  @Get('transactions')
  transactions(@Query(new ZodPipe(adminTransactionsQuerySchema)) query: AdminTransactionsQuery) {
    return this.admin.transactions(query);
  }

  @RequireSecondFactor()
  @Post('grants')
  async grant(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createGrantRequestSchema)) body: CreateGrantRequest,
  ) {
    await this.admin.requireWorkspace(body.workspaceId);
    const { id } = await this.credits.grant(asSession(principal), {
      workspaceId: body.workspaceId,
      kind: body.kind,
      amount: parseNanoUsd(body.amount),
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      idempotencyKey: body.idempotencyKey,
      ...(body.note ? { note: body.note } : {}),
    });
    return { data: await this.admin.transaction(id) };
  }

  @RequireSecondFactor()
  @Post('adjustments')
  async adjust(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createAdjustmentRequestSchema)) body: CreateAdjustmentRequest,
  ) {
    await this.admin.requireWorkspace(body.workspaceId);
    const input = { ...body, amount: parseNanoUsd(body.amount) };
    const { id } = await this.corrections.adjust(asSession(principal), input);
    return { data: await this.admin.transaction(id) };
  }

  @RequireSecondFactor()
  @Post('reversals')
  async reverse(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createReversalRequestSchema)) body: CreateReversalRequest,
  ) {
    const { id } = await this.corrections.reverse(asSession(principal), body.transactionId, {
      reason: body.reason,
      idempotencyKey: body.idempotencyKey,
      amount: body.amount === undefined ? undefined : parseNanoUsd(body.amount),
    });
    return { data: await this.admin.transaction(id) };
  }

  @RequireSecondFactor()
  @Post('usage/:id/refund')
  async refundUsage(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(refundRequestSchema)) body: RefundRequest,
  ) {
    const input = { ...body, amount: parseNanoUsd(body.amount) };
    const { id: transactionId } = await this.corrections.refundUsage(
      asSession(principal),
      id,
      input,
    );
    return { data: await this.admin.transaction(transactionId) };
  }

  @Get('summary')
  async getSummary(@Query(new ZodPipe(financialSummaryQuerySchema)) query: FinancialSummaryQuery) {
    return {
      data: await this.summary.summarize({
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        workspaceIds: query.workspaceId ? [query.workspaceId] : undefined,
      }),
    };
  }

  @Get('report')
  async getReport(@Query(new ZodPipe(financialReportQuerySchema)) query: FinancialReportQuery) {
    return { data: await this.report.report({ ...query, ...datesOf(query) }) };
  }

  @Get('report/export')
  async exportReport(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(financialReportQuerySchema)) query: FinancialReportQuery,
    @Res() reply: FastifyReply,
  ) {
    const report = await this.report.report({ ...query, ...datesOf(query) });
    const workspaceId = query.workspaceId ?? null;
    void sendFile(
      reply,
      await this.exports.ofReport(
        asSession(principal),
        `financial-by-${query.groupBy}`,
        report,
        FINANCIAL_COLUMNS,
        workspaceId,
      ),
    );
  }

  @Get('reconciliation')
  async check() {
    return { data: await this.admin.check() };
  }

  @Get('reconciliation/holds')
  holds(@Query(new ZodPipe(pageQuerySchema)) query: PageQuery) {
    return this.admin.holds(query);
  }

  @RequireSecondFactor()
  @HttpCode(200)
  @Post('reconciliation/holds/:id/resolve')
  async resolveHold(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(resolveHoldRequestSchema)) body: ResolveHoldRequest,
  ) {
    const supplierCost = body.supplierCost === null ? null : parseNanoUsd(body.supplierCost);
    const resolved = await this.reservations.resolveHold(
      asSession(principal),
      id,
      body.action === 'release'
        ? { action: 'release', supplierCost, reason: body.reason }
        : {
            action: 'settle',
            usage: { ...body.usage, reasoningTokens: 0, source: 'provider' },
            supplierCost,
            reason: body.reason,
          },
    );
    return { data: toResolvedDto(resolved) };
  }

  @Get('reconciliation/usage')
  pendingUsage(@Query(new ZodPipe(pageQuerySchema)) query: PageQuery) {
    return this.admin.pendingUsage(query);
  }

  @RequireSecondFactor()
  @HttpCode(200)
  @Post('reconciliation/usage/:id/resolve')
  async resolveUsage(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(resolveUsageRequestSchema)) body: ResolveUsageRequest,
  ) {
    const resolved = await this.reservations.resolveUsage(asSession(principal), id, {
      ...body,
      supplierCost: parseNanoUsd(body.supplierCost),
    });
    return { data: toResolvedDto(resolved) };
  }
}

/** `{ iban }` of the payee is the column `payeeIban`. */
function prefixed(
  group: 'seller' | 'payee',
  fields: Record<string, string | null | undefined> = {},
): BillingSettingsPatch {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      `${group}${key.charAt(0).toUpperCase()}${key.slice(1)}`,
      value,
    ]),
  );
}

const defined = <T extends object>(fields: { [K in keyof T]: T[K] | undefined }) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>;

function toSettingsDto(settings: BillingSettings, now: Date): BillingSettingsDto {
  const rate = exchangeRateState(settings, now);
  return {
    tomanPerUsd: settings.tomanPerUsd.toString(),
    taxBps: settings.taxBps,
    defaultTargetMarginBps: settings.defaultTargetMarginBps,
    reservationTtlSeconds: settings.reservationTtlSeconds,
    exchangeRate: {
      setAt: settings.exchangeSetAt?.toISOString() ?? null,
      validHours: settings.exchangeValidHours,
      noticeHours: settings.exchangeNoticeHours,
      expiresAt: rate.expiresAt?.toISOString() ?? null,
      expiresSoon: rate.expiresSoon,
      stale: rate.stale,
    },
    alerts: {
      walletUsedPercents: settings.walletAlertPercents,
      budgetUsedPercents: settings.budgetAlertPercents,
      marginWarningBps: settings.marginWarningBps,
    },
    ...invoiceParties(settings),
    updatedAt: settings.updatedAt.toISOString(),
  };
}

function toResolvedDto(resolved: Resolved): ResolvedDto {
  return {
    ...resolved,
    charged: formatNanoUsd(resolved.charged),
    released: formatNanoUsd(resolved.released),
  };
}
