import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Env } from '@muxai/config';
import {
  AppError,
  CLOCK,
  CONNECTION_CHECK_STATUSES,
  SUPPLY_DIRECTORY_PORT,
} from '@muxai/contracts';
import type {
  Clock,
  ConnectionCheckResult,
  ConnectionCheckStatus,
  ProviderKind,
  SupplierBalanceReport,
  SupplierQuotaReport,
  Supported,
  SupplyConnectionPort,
  SupplyDirectoryPort,
  SupplyFailureClass,
  UpstreamContext,
} from '@muxai/contracts';
import {
  connectionOf,
  connectionRefused,
  hasProfileFunctions,
  isSupplySourceAdapter,
  type AdapterRegistry,
  type ConnectionCheck,
} from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';
import { ADAPTERS } from '../../gateway/adapters.provider.ts';
import { effectiveOptions, isContractedKind } from '../../gateway/provider-kinds.ts';

const TIMEOUT_MS = 10_000;

interface Target {
  kind: ProviderKind;
  /** `null` = the connection may not be called: its product or address is not allowed. */
  context: UpstreamContext | null;
}

/** Calls the supplier for one account with that account's credential. Never billable. */
@Injectable()
export class SupplyConnectionService implements SupplyConnectionPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    /** The directory is looked up on use: the inventory in turn depends on this service. */
    private readonly modules: ModuleRef,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async validate(accountId: string): Promise<ConnectionCheck> {
    const { kind, context } = await this.targetOf(accountId, 'validate');
    if (!context) return unavailable(NOT_ALLOWED);
    const adapter = this.adapters.get(kind);
    if (hasProfileFunctions(adapter)) {
      const { ok, status, failureClass } = await adapter.checkConnection(context);
      // The status itself is the detail: nothing of the supplier's answer reaches a screen.
      return { ok, detail: status, ...(failureClass ? { failureClass } : {}) };
    }
    if (!isSupplySourceAdapter(adapter)) return unavailable(adapter ? NO_CHECK : NO_ADAPTER);
    if (!adapter.capabilities().nonBillableHealthCheck) return unavailable(NO_CHECK);
    return adapter.validateConnection(context);
  }

  /** `validate` in the vocabulary of the profiles. */
  async checkConnection(accountId: string): Promise<ConnectionCheckResult> {
    const { ok, detail, failureClass } = await this.validate(accountId);
    return {
      ok,
      status: ok ? 'VERIFIED' : statusOf(detail, failureClass),
      ...(detail === undefined ? {} : { detail }),
      ...(failureClass === undefined ? {} : { failureClass }),
      checkedAt: this.clock.now().toISOString(),
    };
  }

  async fetchQuota(accountId: string): Promise<Supported<SupplierQuotaReport>> {
    const { kind, context } = await this.targetOf(accountId, 'quota');
    if (!context) return { supported: false, reason: NOT_ALLOWED };
    const adapter = this.adapters.get(kind);
    if (!adapter) return { supported: false, reason: NO_ADAPTER };
    if (hasProfileFunctions(adapter)) return adapter.quotaSnapshot(context);
    if (
      !isSupplySourceAdapter(adapter) ||
      !adapter.capabilities().quotaReport ||
      !adapter.quotaSnapshot
    ) {
      return { supported: false, reason: 'quota_report_not_supported' };
    }
    return adapter.quotaSnapshot(context);
  }

  /** Shown and used for warnings; a balance is never turned into capacity. */
  async fetchBalance(accountId: string): Promise<Supported<SupplierBalanceReport>> {
    const { kind, context } = await this.targetOf(accountId, 'balance');
    if (!context) return { supported: false, reason: NOT_ALLOWED };
    const adapter = this.adapters.get(kind);
    if (!hasProfileFunctions(adapter))
      return { supported: false, reason: 'balance_report_not_supported' };
    return adapter.balanceSnapshot(context);
  }

  private async targetOf(accountId: string, purpose: string): Promise<Target> {
    const directory = this.modules.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT, {
      strict: false,
    });
    const [account] = await directory.accountSummaries([accountId]);
    const provider =
      account &&
      (await this.prisma.client.gatewayProvider.findUnique({ where: { id: account.providerId } }));
    if (!provider) throw AppError.notFound('Supply account not found');
    const kind = provider.kind as ProviderKind;
    const options = effectiveOptions(kind, provider.options as Record<string, unknown>);
    const { baseUrl } = provider;
    if (isContractedKind(kind)) {
      const agreement = await directory.agreement(account.agreementId);
      // Asked before the credential is even opened.
      if (connectionRefused(connectionOf({ baseUrl, options }, this.env.MUXAI_MODE), agreement))
        return { kind, context: null };
    }
    return {
      kind,
      context: {
        providerId: provider.id,
        routeId: `supply-${purpose}`,
        baseUrl,
        upstreamModel: '',
        credentials: await directory.credentialsOf(accountId),
        options,
        timeoutMs: TIMEOUT_MS,
        requestId: `supply-${purpose}-${accountId}`,
      },
    };
  }
}

const NO_ADAPTER = 'no_adapter';
const NO_CHECK = 'connection_check_not_supported';
const NOT_ALLOWED = 'connection_not_allowed';
const NO_FREE_CHECK: ConnectionCheckStatus = 'VERIFICATION_PENDING';
/** `detail` of a check that was not made: says nothing about the account. */
export const NOT_CHECKED: readonly unknown[] = [NO_ADAPTER, NO_CHECK, NOT_ALLOWED, NO_FREE_CHECK];
/** For the synthetic subscription adapter, which speaks in failure classes. */
const BY_CLASS: Partial<Record<SupplyFailureClass, ConnectionCheckStatus>> = {
  AUTHENTICATION: 'INVALID_SECRET',
  INVALID_CONFIGURATION: 'NOT_CONFIGURED',
  SUBSCRIPTION_EXPIRED: 'TERM_EXPIRED',
  POLICY_RESTRICTION: 'PRODUCT_NOT_PERMITTED',
  QUOTA_EXHAUSTED: 'SHARED_QUOTA_EXHAUSTED',
  CAPACITY_UNAVAILABLE: 'RATE_LIMITED',
};
function statusOf(detail?: string, failureClass?: SupplyFailureClass): ConnectionCheckStatus {
  const known = CONNECTION_CHECK_STATUSES.find((status) => status === detail);
  if (known) return known;
  if (detail === NO_ADAPTER || detail === NO_CHECK) return NO_FREE_CHECK;
  return (failureClass && BY_CLASS[failureClass]) ?? 'UNKNOWN_UPSTREAM_RESULT';
}

const unavailable = (detail: string): ConnectionCheck => ({
  ok: false,
  detail,
  failureClass: 'INVALID_CONFIGURATION',
});
