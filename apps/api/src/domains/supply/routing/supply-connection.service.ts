import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppError, SUPPLY_DIRECTORY_PORT } from '@muxai/contracts';
import type {
  ProviderKind,
  SupplierQuotaReport,
  Supported,
  SupplyConnectionPort,
  SupplyDirectoryPort,
  UpstreamContext,
} from '@muxai/contracts';
import { isSupplySourceAdapter, type AdapterRegistry, type ConnectionCheck } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ADAPTERS } from '../../gateway/adapters.provider.ts';
import { effectiveOptions } from '../../gateway/provider-kinds.ts';

const TIMEOUT_MS = 10_000;

/** Calls the supplier for one account with that account's credential. Never billable. */
@Injectable()
export class SupplyConnectionService implements SupplyConnectionPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    /** The directory is looked up on use: the inventory in turn depends on this service. */
    private readonly modules: ModuleRef,
  ) {}

  async validate(accountId: string): Promise<ConnectionCheck> {
    const { kind, context } = await this.contextOf(accountId, 'validate');
    const adapter = this.adapters.get(kind);
    if (!isSupplySourceAdapter(adapter)) return unavailable(adapter ? NO_CHECK : NO_ADAPTER);
    if (!adapter.capabilities().nonBillableHealthCheck) return unavailable(NO_CHECK);
    return adapter.validateConnection(context);
  }

  async fetchQuota(accountId: string): Promise<Supported<SupplierQuotaReport>> {
    const { kind, context } = await this.contextOf(accountId, 'quota');
    const adapter = this.adapters.get(kind);
    if (!adapter) return { supported: false, reason: NO_ADAPTER };
    if (
      !isSupplySourceAdapter(adapter) ||
      !adapter.capabilities().quotaReport ||
      !adapter.quotaSnapshot
    ) {
      return { supported: false, reason: 'quota_report_not_supported' };
    }
    return adapter.quotaSnapshot(context);
  }

  private async contextOf(
    accountId: string,
    purpose: string,
  ): Promise<{ kind: ProviderKind; context: UpstreamContext }> {
    const directory = this.modules.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT, {
      strict: false,
    });
    const [account] = await directory.accountSummaries([accountId]);
    const provider =
      account &&
      (await this.prisma.client.gatewayProvider.findUnique({ where: { id: account.providerId } }));
    if (!provider) throw AppError.notFound('Supply account not found');
    return {
      kind: provider.kind as ProviderKind,
      context: {
        providerId: provider.id,
        routeId: `supply-${purpose}`,
        baseUrl: provider.baseUrl,
        upstreamModel: '',
        credentials: await directory.credentialsOf(accountId),
        options: effectiveOptions(provider.kind, provider.options as Record<string, unknown>),
        timeoutMs: TIMEOUT_MS,
        requestId: `supply-${purpose}-${accountId}`,
      },
    };
  }
}

/** `detail` of a check that was not made: says nothing about the account. */
export const NOT_CHECKED: readonly unknown[] = ['no_adapter', 'connection_check_not_supported'];
const NO_ADAPTER = 'no_adapter';
const NO_CHECK = 'connection_check_not_supported';
const unavailable = (detail: string): ConnectionCheck => ({
  ok: false,
  detail,
  failureClass: 'INVALID_CONFIGURATION',
});
