import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { AppError, CLOCK, formatNanoUsd, usdDecimalToNano } from '@muxai/contracts';
import type {
  ApiPage,
  Clock,
  ConfirmBalance,
  CreateCreditPurchase,
  CreateProvider,
  PageQuery,
  Principal,
  ProviderCheckDto,
  ProviderCreditEntryDto,
  ProviderDto,
  ProviderKind,
  ProviderStatus,
  SupplierBalanceReadDto,
  SupplyType,
  SetCredentials,
  UpdateProvider,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import type { GatewayProvider } from '@muxai/database';
import {
  assertUpstreamAllowed,
  isInteractivePlanAddress,
  readVendorBalance,
  type AdapterRegistry,
} from '@muxai/gateway';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';
import { ADAPTERS } from '../adapters.provider.ts';
import {
  CatalogService,
  holdsPlanKey,
  isCapacityProvider,
  isDemoProvider,
} from '../catalog.service.ts';
import { credentialHint, type CredentialVault } from '../credential-vault.ts';
import { DemoCatalogService } from '../demo-catalog.service.ts';
import { hasRequiredCredentials, isContractedKind, PROVIDER_KIND_LIST } from '../provider-kinds.ts';
import { SupplyPorts } from '../supply/supply-ports.service.ts';
import { CREDENTIAL_VAULT } from '../tokens.ts';
import { AuditedChanges, type Note } from './audited-changes.service.ts';
import { ProviderBalanceService } from './provider-balance.service.ts';
import { ProviderHealthService } from './provider-health.service.ts';
import { defined, managedUnderSupply, uniqueOr, type Tx } from './support.ts';

const NO_CREDENTIALS = {
  encryptedCredentials: null,
  credentialHints: {},
  credentialsUpdatedAt: null,
  enabled: false,
};
/** What a changed address, credential or option set says about earlier health results: nothing. */
const UNKNOWN_HEALTH = {
  healthStatus: 'UNKNOWN',
  healthFailures: 0,
  healthCheckedAt: null,
  healthLatencyMs: null,
  healthDetail: null,
} as const;

@Injectable()
export class ProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
    private readonly balances: ProviderBalanceService,
    private readonly health: ProviderHealthService,
    private readonly demoCatalog: DemoCatalogService,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    @Inject(CREDENTIAL_VAULT) private readonly vault: CredentialVault,
    private readonly supply: SupplyPorts,
    private readonly catalog: CatalogService,
  ) {}

  async list(): Promise<ProviderDto[]> {
    await this.demoCatalog.ensure();
    const providers = await this.prisma.client.gatewayProvider.findMany({
      orderBy: { name: 'asc' },
    });
    return Promise.all(providers.map((provider) => this.toDto(provider)));
  }

  async get(id: string): Promise<ProviderDto> {
    return this.toDto(await this.find(id));
  }

  async create(principal: Principal, input: CreateProvider): Promise<ProviderDto> {
    const kind = PROVIDER_KIND_LIST.find((entry) => entry.kind === input.kind);
    if (kind?.availability !== 'available') {
      throw AppError.badRequest(
        'PROVIDER_KIND_UNAVAILABLE',
        'This provider kind cannot be connected in this version.',
      );
    }
    const baseUrl = await this.allowedUrl(input.baseUrl);
    assertAgreementPlace(input);
    const provider = await uniqueOr(
      'PROVIDER_NAME_TAKEN',
      'A provider with this name exists.',
      () =>
        this.changes.run(principal, async (tx, note) => {
          const created = await tx.gatewayProvider.create({
            data: {
              kind: input.kind,
              name: input.name,
              baseUrl,
              options: defined(input.options),
              renewalDate: input.renewalDate ? new Date(input.renewalDate) : null,
              lowBalanceThreshold:
                input.lowBalanceThreshold === null
                  ? null
                  : usdDecimalToNano(input.lowBalanceThreshold),
              supplyType: input.supplyType,
              supplierId: input.supplierId,
              supplyAgreementId: input.supplyAgreementId,
            },
          });
          await note({
            action: 'provider.created',
            targetType: 'provider',
            targetId: created.id,
            metadata: {
              kind: input.kind,
              name: input.name,
              baseUrl,
              supplyType: input.supplyType,
              supplierId: input.supplierId,
              supplyAgreementId: input.supplyAgreementId,
            },
          });
          return created;
        }),
    );
    return this.toDto(provider);
  }

  async update(principal: Principal, id: string, input: UpdateProvider): Promise<ProviderDto> {
    const baseUrl =
      input.baseUrl === undefined ? undefined : await this.allowedUrl(input.baseUrl, id);
    const provider = await uniqueOr(
      'PROVIDER_NAME_TAKEN',
      'A provider with this name exists.',
      () =>
        this.change(principal, id, async (tx, current, note) => {
          const changesSupply =
            input.supplyType !== undefined || input.supplyAgreementId !== undefined;
          if (
            current.kind === 'demo' &&
            (baseUrl !== undefined || input.options !== undefined || changesSupply)
          )
            throw demoFixture();
          const supply = {
            supplyType: input.supplyType ?? current.supplyType,
            supplyAgreementId:
              input.supplyAgreementId === undefined
                ? current.supplyAgreementId
                : input.supplyAgreementId,
          };
          if (changesSupply) assertAgreementPlace(supply);
          // A stored key must never be sent to a server it was not entered for.
          const moved =
            baseUrl !== undefined && new URL(baseUrl).origin !== new URL(current.baseUrl).origin;
          if (moved) await this.assertNoSupplyCredentials(tx, current);
          const options = input.options
            ? defined(input.options)
            : (current.options as Record<string, unknown>);
          const enabled = moved ? false : (input.enabled ?? current.enabled);
          if (enabled) assertNoPlanAddress(baseUrl ?? current.baseUrl);
          if (
            enabled &&
            !isCapacityProvider(supply) &&
            !hasRequiredCredentials(current.kind, options, storedFields(current))
          ) {
            throw notConfigured();
          }
          const updated = await tx.gatewayProvider.update({
            where: { id },
            data: {
              ...defined({
                name: input.name,
                baseUrl,
                options: input.options ? (options as Prisma.InputJsonObject) : undefined,
                enabled: input.enabled,
                renewalDate: mapSent(input.renewalDate, (date) => new Date(date)),
                lowBalanceThreshold: mapSent(input.lowBalanceThreshold, usdDecimalToNano),
                supplyType: input.supplyType,
                supplierId: input.supplierId,
                supplyAgreementId: input.supplyAgreementId,
              }),
              ...(baseUrl !== undefined || input.options ? UNKNOWN_HEALTH : {}),
              ...(moved ? NO_CREDENTIALS : {}),
            },
          });
          await note({
            action: 'provider.updated',
            targetType: 'provider',
            targetId: id,
            metadata: {
              changes: input,
              credentialsRemoved: moved,
            },
          });
          return updated;
        }),
    );
    if (input.lowBalanceThreshold !== undefined) await this.balances.watch(provider);
    return this.toDto(provider);
  }

  async setCredentials(
    principal: Principal,
    id: string,
    input: SetCredentials,
  ): Promise<ProviderDto> {
    const provider = await this.change(principal, id, async (tx, current, note) => {
      if (current.kind === 'demo') throw demoFixture();
      const fields =
        PROVIDER_KIND_LIST.find((entry) => entry.kind === current.kind)?.credentialFields ?? [];
      const names = Object.keys(input.credentials);
      const unknown = names.find((name) => !fields.some((field) => field.name === name));
      if (unknown !== undefined || names.length === 0) {
        throw AppError.badRequest(
          'UNKNOWN_CREDENTIAL_FIELD',
          'Send exactly the fields this provider kind needs.',
          {
            expected: fields.map((field) => field.name),
          },
        );
      }
      assertNoPlanAddress(current.baseUrl);
      if (holdsPlanKey(current, input.credentials)) {
        throw AppError.badRequest(
          'INTERACTIVE_PLAN_KEY',
          'This key belongs to a plan that its seller limits to interactive use. It was not stored.',
        );
      }
      await this.assertNotInInventory(tx, input.credentials);
      const updated = await tx.gatewayProvider.update({
        where: { id },
        data: {
          encryptedCredentials: this.vault.seal(id, input.credentials),
          credentialHints: Object.fromEntries(
            Object.entries(input.credentials).map(([name, value]) => [name, credentialHint(value)]),
          ),
          credentialsUpdatedAt: this.clock.now(),
          ...UNKNOWN_HEALTH,
        },
      });
      await note({
        action: 'provider.credentials_set',
        targetType: 'provider',
        targetId: id,
        metadata: { fields: names },
      });
      return updated;
    });
    return this.toDto(provider);
  }

  async removeCredentials(principal: Principal, id: string): Promise<ProviderDto> {
    const provider = await this.change(principal, id, async (tx, current, note) => {
      if (current.kind === 'demo') throw demoFixture();
      const updated = await tx.gatewayProvider.update({
        where: { id },
        data: { ...NO_CREDENTIALS, ...UNKNOWN_HEALTH },
      });
      await note({
        action: 'provider.credentials_removed',
        targetType: 'provider',
        targetId: id,
        metadata: {},
      });
      return updated;
    });
    return this.toDto(provider);
  }

  async check(id: string): Promise<ProviderCheckDto> {
    const provider = await this.find(id);
    const result = await this.health.check(provider);
    if (!result)
      throw notConfigured(
        'This provider has no check: credentials, adapter or health check are missing.',
      );
    return { ...result, provider: await this.get(id) };
  }

  /** Asks the supplier now. The answer is shown beside our own figures and changes none of them. */
  async supplierBalance(id: string): Promise<SupplierBalanceReadDto> {
    const provider = await this.find(id);
    const { kind, baseUrl } = provider;
    const answer = await readVendorBalance(
      { kind, baseUrl, apiKey: this.catalog.credentialsOf(provider)?.apiKey ?? null },
      { mode: this.env.MUXAI_MODE },
    );
    return answer.ok
      ? { report: answer.report, reason: null }
      : { report: null, reason: answer.reason };
  }

  async creditEntries(id: string, page: PageQuery): Promise<ApiPage<ProviderCreditEntryDto>> {
    await this.find(id);
    const rows = await this.prisma.client.providerCreditEntry.findMany({
      where: { providerId: id, ...afterCursor('occurredAt', page.cursor) },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
    });
    return toPage(
      rows,
      page.limit,
      (row) => row.occurredAt,
      (row) => ({
        id: row.id,
        type: row.type,
        amount: formatNanoUsd(row.amount),
        fees: row.fees === null ? null : formatNanoUsd(row.fees),
        reference: row.reference,
        note: row.note,
        occurredAt: row.occurredAt.toISOString(),
        createdByUserId: row.createdByUserId,
      }),
    );
  }

  async addPurchase(
    principal: Principal,
    id: string,
    input: CreateCreditPurchase,
  ): Promise<ProviderDto> {
    const amount = usdDecimalToNano(input.amount);
    if (amount === 0n)
      throw AppError.badRequest('VALIDATION_ERROR', 'The amount must be greater than zero.');
    const occurredAt = input.occurredAt ? new Date(input.occurredAt) : this.clock.now();
    if (occurredAt > this.clock.now()) {
      throw AppError.badRequest('VALIDATION_ERROR', 'occurredAt must not be in the future.');
    }
    return this.addEntry(principal, id, 'provider.credit_purchased', {
      type: 'PURCHASE',
      amount,
      fees: usdDecimalToNano(input.fees),
      reference: input.reference,
      note: input.note,
      occurredAt,
    });
  }

  confirmBalance(principal: Principal, id: string, input: ConfirmBalance): Promise<ProviderDto> {
    return this.addEntry(principal, id, 'provider.balance_confirmed', {
      type: 'CONFIRMED_BALANCE',
      amount: usdDecimalToNano(input.amount),
      note: input.note,
      occurredAt: this.clock.now(),
    });
  }

  /** Shared by the list, the health page and the settings page. */
  status(provider: GatewayProvider): ProviderStatus {
    if (!this.adapters.has(provider.kind as ProviderKind)) return 'unavailable';
    if (isInteractivePlanAddress(provider.baseUrl)) return 'not_configured';
    const options = provider.options as Record<string, unknown>;
    if (
      !isCapacityProvider(provider) &&
      !hasRequiredCredentials(provider.kind, options, storedFields(provider))
    )
      return 'not_configured';
    if (!provider.enabled) return 'disabled';
    return provider.healthStatus === 'UNHEALTHY' ? 'unhealthy' : 'ready';
  }

  private async addEntry(
    principal: Principal,
    providerId: string,
    action: string,
    entry: Omit<Prisma.ProviderCreditEntryUncheckedCreateInput, 'providerId'>,
  ): Promise<ProviderDto> {
    const provider = await this.find(providerId);
    if (isContractedKind(provider.kind)) throw managedUnderSupply();
    await this.changes.run(principal, async (tx, note) => {
      await tx.providerCreditEntry.create({
        data: { ...entry, providerId, createdByUserId: userOf(principal) },
      });
      await note({
        action: action,
        targetType: 'provider',
        targetId: providerId,
        metadata: {
          amountUsd: formatNanoUsd(BigInt(entry.amount)),
          ...(entry.fees ? { feesUsd: formatNanoUsd(BigInt(entry.fees)) } : {}),
          reference: entry.reference ?? null,
        },
      });
    });
    await this.balances.watch(provider);
    return this.get(providerId);
  }

  private async find(id: string): Promise<GatewayProvider> {
    const provider = await this.prisma.client.gatewayProvider.findUnique({ where: { id } });
    if (!provider) throw AppError.notFound('Provider not found');
    return provider;
  }

  /** Serializes changes of one provider: address and credentials must not change past each other. */
  private change(
    principal: Principal,
    id: string,
    action: (tx: Tx, current: GatewayProvider, note: Note) => Promise<GatewayProvider>,
  ): Promise<GatewayProvider> {
    return this.changes.run(principal, async (tx, note) => {
      await tx.$queryRaw`SELECT id FROM gateway_providers WHERE id = ${id} FOR UPDATE`;
      const current = await tx.gatewayProvider.findUnique({ where: { id } });
      if (!current) throw AppError.notFound('Provider not found');
      if (isContractedKind(current.kind)) throw managedUnderSupply();
      return action(tx, current, note);
    });
  }

  /**
   * The provider's own key is removed when it moves. The keys of supply accounts belong to the
   * inventory, so the move is refused until they are gone there, and also when the inventory
   * cannot say. The lock on the provider keeps new ones out until the move is committed, so the
   * question belongs into its transaction. Without an inventory there are no such keys, except perhaps for capacity supply.
   */
  private async assertNoSupplyCredentials(tx: Tx, provider: GatewayProvider): Promise<void> {
    const { directory } = this.supply;
    if (!directory && !isCapacityProvider(provider)) return;
    const usage = await directory
      ?.providerUsage(provider.id, { transaction: tx })
      .catch(() => null);
    if (!usage) {
      throw new AppError(
        503,
        'SUPPLY_USAGE_UNKNOWN',
        'It cannot be checked whether supply credentials exist for this provider. Try again later.',
      );
    }
    if (usage.credentials > 0) {
      throw AppError.conflict(
        'PROVIDER_IN_USE_BY_SUPPLY',
        'Supply accounts have credentials for this address. Remove them before moving the provider.',
        { accounts: usage.accounts, credentials: usage.credentials },
      );
    }
  }

  /**
   * A key bought under a supplier agreement must not be used as an ordinary metered key (D-P3-2).
   * Asked after the provider row is locked. When the inventory cannot say, its own error stands:
   * not knowing is never taken as "not in the inventory".
   */
  private async assertNotInInventory(
    tx: Tx,
    credentials: Readonly<Record<string, string>>,
  ): Promise<void> {
    const known = await this.supply.directory?.credentialInInventory(credentials, {
      transaction: tx,
    });
    if (known) {
      throw AppError.conflict(
        'CREDENTIAL_BELONGS_TO_SUPPLY',
        'This credential belongs to capacity under a supplier agreement and cannot be used here.',
      );
    }
  }

  private async allowedUrl(value: string, providerId?: string): Promise<string> {
    if (providerId && (await this.find(providerId)).kind === 'demo') throw demoFixture();
    // Before the name is looked up: nothing about such an address is asked anywhere.
    assertNoPlanAddress(value);
    try {
      const url = await assertUpstreamAllowed(value, this.env.MUXAI_MODE);
      return url.href.replace(/\/+$/, '');
    } catch (error) {
      throw AppError.badRequest(
        'DESTINATION_NOT_ALLOWED',
        'This address cannot be used as a provider.',
        {
          reason:
            error instanceof Error && error.message.startsWith('upstream')
              ? error.message
              : 'the host could not be resolved',
        },
      );
    }
  }

  private async toDto(provider: GatewayProvider): Promise<ProviderDto> {
    const [balance, routeCount] = await Promise.all([
      this.balances.toDto(provider),
      this.prisma.client.providerRoute.count({ where: { providerId: provider.id } }),
    ]);
    return {
      id: provider.id,
      kind: provider.kind as ProviderKind,
      name: provider.name,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      demo: isDemoProvider(provider),
      status: this.status(provider),
      credentials: {
        configured: provider.encryptedCredentials !== null,
        hints: provider.credentialHints as Record<string, string | null>,
        updatedAt: provider.credentialsUpdatedAt?.toISOString() ?? null,
      },
      options: provider.options as Record<string, unknown>,
      renewalDate: provider.renewalDate?.toISOString().slice(0, 10) ?? null,
      health: {
        status: provider.healthStatus,
        checkedAt: provider.healthCheckedAt?.toISOString() ?? null,
        latencyMs: provider.healthLatencyMs,
        detail: provider.healthDetail,
      },
      balance,
      supplyType: provider.supplyType as SupplyType,
      supplierId: provider.supplierId,
      supplyAgreementId: provider.supplyAgreementId,
      routeCount,
      createdAt: provider.createdAt.toISOString(),
      updatedAt: provider.updatedAt.toISOString(),
    };
  }
}

/** Names of the stored fields; the hints are written together with the encrypted values. */
function storedFields(provider: GatewayProvider): Record<string, unknown> | null {
  if (!provider.encryptedCredentials) return null;
  return Object.fromEntries(
    Object.keys(provider.credentialHints as object).map((name) => [name, true]),
  );
}

/** `null` clears a value and `undefined` leaves it alone; both pass through. */
function mapSent<T, R>(value: T | null | undefined, map: (value: T) => R): R | null | undefined {
  return value === null || value === undefined ? (value as null | undefined) : map(value);
}

function userOf(principal: Principal): string | null {
  return principal.kind === 'session' ? principal.userId : null;
}

/** An agreement attached to a capacity provider would be ignored, so it is refused. */
function assertAgreementPlace(input: {
  supplyType: string;
  supplyAgreementId: string | null;
}): void {
  if (input.supplyAgreementId !== null && isCapacityProvider(input)) {
    throw AppError.badRequest(
      'AGREEMENT_PER_ACCOUNT',
      'Capacity supply takes its agreement from the supply account.',
    );
  }
}

/** No agreement of this platform covers such a product, so it has no place under Providers. */
function assertNoPlanAddress(address: string): void {
  if (isInteractivePlanAddress(address))
    throw AppError.badRequest(
      'INTERACTIVE_PLAN_ADDRESS',
      'This address belongs to a plan that its seller limits to interactive use. It cannot serve a backend.',
    );
}

const demoFixture = (): AppError =>
  AppError.conflict('DEMO_FIXTURE', 'The local demo provider cannot be changed that way.');
const notConfigured = (message = 'Enter the credentials of this provider first.'): AppError =>
  AppError.conflict('PROVIDER_NOT_CONFIGURED', message);
