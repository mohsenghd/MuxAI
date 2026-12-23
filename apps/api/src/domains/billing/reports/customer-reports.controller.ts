import { Controller, Get, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  reportRangeQuerySchema,
  usageReportQuerySchema,
  type Principal,
  type ReportRangeQuery,
  type SubscriptionUsageRow,
  type UsageReportQuery,
  type UsageReportRow,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../../common/auth/decorators.ts';
import { sendFile } from '../../../common/downloads/send-file.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import type { Column } from '../exports/csv.ts';
import { ExportsService } from '../exports/exports.service.ts';
import { CustomerReportsService } from './customer-reports.service.ts';
import { datesOf } from './range.ts';

@Controller('api/billing/reports')
export class CustomerReportsController {
  constructor(
    private readonly reports: CustomerReportsService,
    private readonly exports: ExportsService,
  ) {}

  @Get('usage')
  async usage(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(usageReportQuerySchema)) query: UsageReportQuery,
  ) {
    return { data: await this.reports.usage(asSession(principal), usageQuery(query)) };
  }

  @Get('subscriptions')
  async subscriptions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(reportRangeQuerySchema)) query: ReportRangeQuery,
  ) {
    return { data: await this.reports.subscriptions(asSession(principal), datesOf(query)) };
  }

  @Get('credit-allocations')
  async creditAllocations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(reportRangeQuerySchema)) query: ReportRangeQuery,
  ) {
    return { data: await this.reports.creditAllocations(asSession(principal), datesOf(query)) };
  }

  @RequireAdmin()
  @Get('usage/export')
  async exportUsage(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(usageReportQuerySchema)) query: UsageReportQuery,
    @Res() reply: FastifyReply,
  ) {
    const session = asSession(principal);
    const report = await this.reports.usage(session, usageQuery(query));
    const name = `usage-by-${query.groupBy}`;
    void sendFile(reply, await this.exports.ofReport(session, name, report, USAGE));
  }

  @RequireAdmin()
  @Get('subscriptions/export')
  async exportSubscriptions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(reportRangeQuerySchema)) query: ReportRangeQuery,
    @Res() reply: FastifyReply,
  ) {
    const session = asSession(principal);
    const report = await this.reports.subscriptions(session, datesOf(query));
    void sendFile(
      reply,
      await this.exports.ofReport(session, 'subscription-usage', report, SUBSCRIPTIONS),
    );
  }
}

const usageQuery = (query: UsageReportQuery) => ({ groupBy: query.groupBy, ...datesOf(query) });

type Tokens = Pick<
  UsageReportRow,
  'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens'
>;
const TOKENS: Column<Tokens>[] = [
  { header: 'input_tokens', value: (r) => r.inputTokens },
  { header: 'cached_input_tokens', value: (r) => r.cachedInputTokens },
  { header: 'cache_write_tokens', value: (r) => r.cacheWriteTokens },
  { header: 'output_tokens', value: (r) => r.outputTokens },
];

const USAGE: Column<UsageReportRow>[] = [
  { header: 'key', text: true, value: (r) => r.key },
  { header: 'name', text: true, value: (r) => r.label },
  { header: 'requests', value: (r) => r.requests },
  ...TOKENS,
  { header: 'wallet_charged_usd', value: (r) => r.walletCharged },
  { header: 'refunded_usd', value: (r) => r.refunded },
  { header: 'allowance_used_usd', value: (r) => r.allowanceUsed },
];

const SUBSCRIPTIONS: Column<SubscriptionUsageRow>[] = [
  { header: 'subscription_id', text: true, value: (r) => r.subscriptionId },
  { header: 'plan', text: true, value: (r) => r.planName },
  { header: 'seat', value: (r) => r.seatPosition },
  { header: 'period_start', value: (r) => r.periodStart },
  { header: 'period_end', value: (r) => r.periodEnd },
  { header: 'user_id', text: true, value: (r) => r.userId },
  { header: 'user_name', text: true, value: (r) => r.userName },
  { header: 'requests', value: (r) => r.requests },
  ...TOKENS,
  { header: 'used_usd', value: (r) => r.used },
  { header: 'period_limit_usd', value: (r) => r.limit },
];
