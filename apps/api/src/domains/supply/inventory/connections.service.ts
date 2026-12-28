// Connections: one product of one seller under one agreement. The only writer of provider rows of
// kind `contracted_supplier`. A new one is always switched off, and its address is chosen from what
// the profile documents or the agreement approves, never typed.
import { Injectable } from '@nestjs/common';
import {
  AppError,
  formatNanoUsd,
  type AccessMethod,
  type ApiPage,
  type CommercialMode,
  type ConnectionPolicyDto,
  type CreateSupplyConnection,
  type OverageControlGap,
  type Principal,
  type ProfileRef,
  type ReasonCode,
  type SetConnectionModels,
  type SupplierProfile,
  type SupplyConnectionDto,
  type SupplyConnectionQuery,
  type UpdateSupplyConnection,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { allowsBaseUrl, resolveBaseUrl, SYNTHETIC_MODEL_PREFIX } from '@muxai/gateway';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import {
  addressApproved,
  ConnectionLookup,
  CONTRACTED_KIND,
  enableRefusal,
  isPending,
  needsOverageControl,
  onAgreement,
  renewalRefusal,
  WITHOUT_ACCESS,
  type ConnectionFacts,
} from './connection-facts.ts';
import { blockingGaps, gapsIn, OverageControlService } from './overage-control.service.ts';
import { connectRefusal, METERED_KINDS } from './profiles.service.ts';
import { lockProviders } from './provider-origin.ts';
import {
  defined,
  InventoryWork,
  iso,
  operatorId,
  refused,
  unknownReference,
  type Tx,
  type Work,
} from './support.ts';

const INCLUDE = {
  agreement: { include: { supplier: { select: { name: true } } } },
} as const satisfies Prisma.SupplyConnectionInclude;
type Row = Prisma.SupplyConnectionGetPayload<{ include: typeof INCLUDE }>;

/** Health of another address or profile says nothing about this one. */
const UNKNOWN_HEALTH = {
  healthStatus: 'UNKNOWN',
  healthFailures: 0,
  healthCheckedAt: null,
  healthLatencyMs: null,
  healthDetail: null,
} as const;

interface Target {
  region?: string | null | undefined;
  address?: string | null | undefined;
  hostLabels?: Record<string, string> | undefined;
}

@Injectable()
export class ConnectionsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly lookup: ConnectionLookup,
    private readonly overage: OverageControlService,
  ) {}

  async list(query: SupplyConnectionQuery): Promise<ApiPage<SupplyConnectionDto>> {
    const { db } = this.work;
    const { cursor } = query;
    const named = query.search
      ? await db.gatewayProvider.findMany({
          where: {
            kind: CONTRACTED_KIND,
            name: { contains: query.search, mode: 'insensitive' },
          },
          select: { id: true },
        })
      : null;
    // The key is called `providerId` here; the cursor speaks of `id`.
    const { OR } = afterCursor('createdAt', cursor) as { OR?: Record<string, unknown>[] };
    const after = OR?.map(({ id, ...rest }) =>
      id === undefined ? rest : { ...rest, providerId: id },
    );
    const rows = await db.supplyConnection.findMany({
      where: {
        ...defined({ agreementId: query.agreementId, supplierId: query.supplierId }),
        ...(named ? { providerId: { in: named.map(({ id }) => id) } } : {}),
        ...(after ? { OR: after as Prisma.SupplyConnectionWhereInput[] } : {}),
      },
      include: INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { providerId: 'desc' }],
      take: query.limit + 1,
    });
    const dtos = await this.toDtos(rows.slice(0, query.limit));
    const page = toPage(
      rows.map((row) => ({ id: row.providerId, createdAt: row.createdAt })),
      query.limit,
      (row) => row.createdAt,
      ({ id }) => id,
    );
    return { data: dtos, nextCursor: page.nextCursor };
  }

  async get(id: string): Promise<SupplyConnectionDto> {
    const row = await this.work.db.supplyConnection.findUnique({
      where: { providerId: id },
      include: INCLUDE,
    });
    const [dto] = row ? await this.toDtos([row]) : [];
    if (!dto) throw AppError.notFound();
    return dto;
  }

  async create(principal: Principal, input: CreateSupplyConnection): Promise<SupplyConnectionDto> {
    const { name, agreementId, accessMethod, commercialMode, supplyType, ...target } = input;
    const profile = this.lookup.profile(input);
    if (!profile) throw unknownReference('profileId');
    assertMode(profile, commercialMode, 'create');
    const createdByUserId = operatorId(principal);
    const id = await this.work.run(principal, async ({ tx, note }) => {
      const agreement = await shareAgreement(tx, agreementId);
      if (!agreement) throw unknownReference('agreementId');
      if (agreement.status === 'TERMINATED' || agreement.status === 'EXPIRED')
        throw refused('create', { code: 'AGREEMENT_STATUS', params: { status: agreement.status } });
      const { region, baseUrl } = addressOf(
        profile,
        agreement.approvedOrigins,
        target,
        accessMethod,
        this.lookup.fixtureOrigin,
      );
      const provider = await tx.gatewayProvider.create({
        data: {
          kind: CONTRACTED_KIND,
          name,
          baseUrl,
          options: optionsOf(profile, region),
          supplyType,
          supplierId: agreement.supplierId,
          enabled: false,
        },
      });
      await tx.supplyConnection.create({
        data: {
          providerId: provider.id,
          agreementId,
          supplierId: agreement.supplierId,
          commercialMode,
          accessMethod,
          createdByUserId,
        },
      });
      await note('supply.connection.created', 'supply_connection', provider.id, {
        name,
        agreementId,
        profileId: profile.id,
        profileVersion: profile.version,
        region,
        address: baseUrl || null,
        commercialMode,
        accessMethod,
        supplyType,
      });
      return provider.id;
    });
    return this.get(id);
  }

  async update(
    principal: Principal,
    id: string,
    { name, ...input }: UpdateSupplyConnection,
  ): Promise<SupplyConnectionDto> {
    return this.change(principal, id, async (work, facts) => {
      const configured = Object.values(input).some((value) => value !== undefined);
      const data = configured ? await this.configure(work.tx, facts, input) : {};
      await work.tx.gatewayProvider.update({
        where: { id },
        data: { ...defined({ name }), ...data },
      });
      await work.note('supply.connection.updated', 'supply_connection', id, {
        changes: { ...defined({ name }), ...input },
        ...(data.baseUrl === undefined ? {} : { address: data.baseUrl || null }),
      });
    });
  }

  /** The whole mapping: what is left out is switched off, because requests refer to its route. */
  async setModels(
    principal: Principal,
    id: string,
    { models }: SetConnectionModels,
  ): Promise<SupplyConnectionDto> {
    return this.change(principal, id, async ({ tx, note }, { profile }) => {
      if (!profile) throw refused('set_models', { code: 'PROFILE_UNKNOWN' });
      const known = await tx.aiModel.findMany({
        where: { id: { in: models.map(({ modelId }) => modelId) } },
        select: { id: true, kind: true, demo: true },
      });
      const synthetic = profile.channel === 'SYNTHETIC';
      for (const { modelId, upstreamModel } of models) {
        const model = known.find((entry) => entry.id === modelId);
        if (!model) throw unknownReference('modelId');
        // A real model name is never answered by a fixture, nor the other way round.
        const fixture = model.demo && model.id.startsWith(SYNTHETIC_MODEL_PREFIX);
        if (model.kind !== 'CHAT' || (synthetic ? !fixture : model.demo))
          throw invalid('MODEL_MODE_MISMATCH', 'This model cannot be served by this product.', {
            field: 'modelId',
            modelId,
          });
        if (
          profile.models.length > 0 &&
          !profile.models.some((entry) => entry.upstreamModel === upstreamModel)
        )
          throw invalid(
            'UPSTREAM_MODEL_NOT_IN_PROFILE',
            'The supplier profile does not list this model.',
            { field: 'upstreamModel', modelId },
          );
      }
      const routes = await tx.providerRoute.findMany({ where: { providerId: id } });
      const wanted = (route: { modelId: string; upstreamModel: string }) =>
        models.some((m) => m.modelId === route.modelId && m.upstreamModel === route.upstreamModel);
      await tx.providerRoute.updateMany({
        where: { id: { in: routes.filter((route) => !wanted(route)).map((route) => route.id) } },
        data: { enabled: false },
      });
      for (const { modelId, upstreamModel, enabled } of models)
        await tx.providerRoute.upsert({
          where: {
            modelId_providerId_upstreamModel: { modelId, providerId: id, upstreamModel },
          },
          create: { modelId, providerId: id, upstreamModel, enabled },
          update: { enabled },
        });
      await note('supply.connection.models_set', 'supply_connection', id, { models });
    });
  }

  async setEnabled(
    principal: Principal,
    id: string,
    enabled: boolean,
  ): Promise<SupplyConnectionDto> {
    const action = enabled ? 'enable' : 'disable';
    return this.change(principal, id, async ({ tx, note }, facts) => {
      if (enabled) {
        const models = await tx.providerRoute.count({ where: { providerId: id, enabled: true } });
        const refusal = enableRefusal(facts, models);
        if (refusal) throw refused(action, refusal);
        const routed = await tx.supplyAccount.findMany({
          where: { providerId: id, routingEnabled: true },
          select: { id: true },
          orderBy: { id: 'asc' },
        });
        await this.overage.assertControlled(
          tx,
          action,
          facts,
          routed.map((account) => account.id),
        );
      } else if (!facts.enabled) throw refused(action, { code: 'ALREADY_DISABLED' });
      await tx.gatewayProvider.update({ where: { id }, data: { enabled } });
      await note(`supply.connection.${action}d`, 'supply_connection', id);
    });
  }

  /** Everything but the name: only while nothing is served through it. */
  private async configure(
    tx: Tx,
    facts: ConnectionFacts,
    input: Omit<UpdateSupplyConnection, 'name'>,
  ): Promise<Prisma.GatewayProviderUncheckedUpdateInput & { baseUrl?: string }> {
    const { id, ref } = facts;
    const accounts = await tx.supplyAccount.findMany({
      where: { providerId: id, archivedAt: null },
      select: { state: true, routingEnabled: true, autoRenewal: true },
    });
    const refusal = configureRefusal(
      facts,
      accounts.some((account) => account.routingEnabled),
    );
    if (refusal) throw refused('configure', refusal);
    const profile = this.lookup.profile({
      profileId: ref?.profileId ?? '',
      profileVersion: input.profileVersion ?? ref?.profileVersion ?? 0,
    });
    if (!profile)
      throw input.profileVersion === undefined
        ? refused('configure', { code: 'PROFILE_UNKNOWN' })
        : unknownReference('profileVersion');
    const accessMethod = input.accessMethod ?? facts.accessMethod;
    const commercialMode = input.commercialMode ?? facts.commercialMode;
    assertMode(profile, commercialMode, 'configure');
    const notRenewed = renewalRefusal({ commercialMode });
    if (notRenewed && accounts.some(({ autoRenewal }) => autoRenewal))
      throw refused('configure', notRenewed);

    const { region: givenRegion, address, hostLabels } = input;
    const targeted = [givenRegion, address, hostLabels].some((value) => value !== undefined);
    const before = { region: ref?.region ?? null, baseUrl: facts.baseUrl ?? '' };
    const target =
      targeted || (before.baseUrl === '' && accessMethod === 'PROGRAMMATIC_CREDENTIAL')
        ? addressOf(
            profile,
            facts.agreement.approvedOrigins,
            { address, hostLabels, region: givenRegion ?? before.region },
            accessMethod,
            this.lookup.fixtureOrigin,
          )
        : before;
    // A newer version of the profile may no longer name the address.
    if (
      !targeted &&
      target.baseUrl !== '' &&
      !addressApproved({
        ...facts,
        profile,
        baseUrl: target.baseUrl,
        ref: { profileId: profile.id, profileVersion: profile.version, region: target.region },
      })
    )
      throw notAllowed('address');

    const credentials = await tx.supplyCredential.count({ where: { providerId: id } });
    const moved = target.baseUrl !== before.baseUrl || target.region !== before.region;
    const closing = accessMethod === 'PORTAL_LOGIN_ONLY' && !isPending(facts);
    // A stored key is never sent to an address it was not entered for.
    if (credentials > 0 && (moved || closing))
      throw refused('configure', { code: 'CREDENTIALS_STORED', params: { credentials } });
    if (closing && accounts.some(({ state }) => !WITHOUT_ACCESS.includes(state)))
      throw refused('configure', { code: 'CONNECTION_IN_SERVICE' });
    await tx.supplyConnection.update({
      where: { providerId: id },
      data: { accessMethod, commercialMode },
    });
    return {
      baseUrl: target.baseUrl,
      options: optionsOf(profile, target.region),
      ...UNKNOWN_HEALTH,
    };
  }

  /** Locks the agreement (shared) and then the provider, as an approval does. */
  private async change(
    principal: Principal,
    id: string,
    apply: (work: Work, facts: ConnectionFacts) => Promise<void>,
  ): Promise<SupplyConnectionDto> {
    await this.work.run(principal, async (work) => {
      const { tx } = work;
      const row = await tx.supplyConnection.findUnique({ where: { providerId: id } });
      if (!row) throw AppError.notFound();
      await shareAgreement(tx, row.agreementId);
      await lockProviders(tx, [id]);
      const facts = await this.lookup.one(tx, id);
      if (!facts) throw AppError.notFound();
      await apply(work, facts);
    });
    return this.get(id);
  }

  private async toDtos(rows: Row[]): Promise<SupplyConnectionDto[]> {
    const { db } = this.work;
    const ids = rows.map((row) => row.providerId);
    if (ids.length === 0) return [];
    const [facts, providers, routes, accounts] = await Promise.all([
      this.lookup.of(db, ids),
      db.gatewayProvider.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, supplyType: true, createdAt: true, updatedAt: true },
      }),
      db.providerRoute.findMany({
        where: { providerId: { in: ids } },
        include: { model: { select: { displayName: true } } },
        orderBy: [{ enabled: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],
      }),
      db.supplyAccount.findMany({
        where: { providerId: { in: ids }, archivedAt: null },
        select: { id: true, displayName: true, providerId: true, routingEnabled: true },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const gaps =
      accounts.length === 0
        ? new Map<string, OverageControlGap[]>()
        : await this.overage.gapsOf(accounts.map((account) => account.id));
    return rows.flatMap((row) => {
      const own = facts.get(row.providerId);
      const provider = providers.find(({ id }) => id === row.providerId);
      if (!own || !provider) return [];
      const mine = accounts.filter((account) => account.providerId === row.providerId);
      const models = new Map<string, SupplyConnectionDto['models'][number]>();
      // Of several mappings of one model the one in use, else the last one.
      for (const route of routes)
        if (route.providerId === row.providerId && !models.has(route.modelId))
          models.set(route.modelId, {
            routeId: route.id,
            modelId: route.modelId,
            modelName: route.model.displayName,
            upstreamModel: route.upstreamModel,
            enabled: route.enabled,
          });
      const { profile, ref } = own;
      return [
        {
          id: row.providerId,
          name: provider.name,
          agreementId: row.agreementId,
          agreementName: row.agreement.name,
          supplierId: row.supplierId,
          supplierName: row.agreement.supplier.name,
          profile: {
            id: ref?.profileId ?? '',
            version: ref?.profileVersion ?? 0,
            latestVersion: ref && this.lookup.latestVersion(ref.profileId),
            label: profile && { ...profile.label },
            family: profile?.family ?? null,
            channel: profile?.channel ?? null,
          },
          commercialMode: own.commercialMode,
          accessMethod: own.accessMethod,
          supplyType: provider.supplyType as SupplyConnectionDto['supplyType'],
          region: ref?.region ?? null,
          address: own.baseUrl,
          addressApproved: addressApproved(own),
          enabled: own.enabled,
          askSellerFor: isPending(own) ? [...(profile?.requires ?? [])] : [],
          models: [...models.values()].sort((a, b) => a.modelName.localeCompare(b.modelName)),
          policy: profile && this.policyOf(row, own, profile, mine, gaps),
          accountCount: mine.length,
          createdAt: provider.createdAt.toISOString(),
          updatedAt: provider.updatedAt.toISOString(),
          allowedActions: [
            item('edit', null),
            item(
              'configure',
              configureRefusal(
                own,
                mine.some((account) => account.routingEnabled),
              ),
            ),
            item('set_models', profile ? null : { code: 'PROFILE_UNKNOWN' }),
            item(
              'enable',
              enableRefusal(own, [...models.values()].filter((model) => model.enabled).length),
            ),
            item('disable', own.enabled ? null : { code: 'ALREADY_DISABLED' }),
          ],
        },
      ];
    });
  }

  private policyOf(
    { agreement }: Row,
    facts: ConnectionFacts,
    profile: SupplierProfile,
    accounts: { id: string; displayName: string }[],
    gaps: Map<string, OverageControlGap[]> | null,
  ): ConnectionPolicyDto {
    const now = this.work.now();
    const { validFrom, validTo, overflowCap } = agreement;
    const approved = agreement.status === 'APPROVED';
    const cap = approved && facts.commercialMode === 'HYBRID' ? overflowCap : null;
    return {
      agreementStatus: agreement.status,
      agreementInForce:
        approved && validFrom !== null && validFrom <= now && (validTo === null || validTo > now),
      validFrom: iso(validFrom),
      validTo: iso(validTo),
      apiDistributionAllowed: agreement.apiDistributionAllowed,
      studioUseAllowed: agreement.studioUseAllowed,
      capacitySharing: agreement.capacitySharing,
      customerScope: agreement.customerScope,
      permittedSegments: agreement.permittedSegments,
      permittedWorkspaceIds: agreement.permittedWorkspaceIds,
      dataRequirements: agreement.dataRequirements,
      permittedRoutingStrategies: agreement.permittedRoutingStrategies,
      exclusiveUse: agreement.exclusiveUse,
      overage: profile.overage,
      supplierHardStopAvailable: profile.supplierHardStopAvailable,
      overflow: {
        behaviour: cap === null ? 'BLOCKED' : 'METERED_UP_TO_CAP',
        cap: cap === null ? null : formatNanoUsd(cap),
      },
      usageEvidence: profile.quota
        ? 'SUPPLIER_REPORT'
        : profile.usage.inResponse
          ? 'RESPONSES'
          : 'NONE',
      chargeUnits: [...profile.chargeUnits],
      keysShareAccountQuota: profile.keysShareAccountQuota,
      overageControl: accounts.flatMap(({ id, displayName }) => {
        const found = gapsIn(gaps, facts, id);
        // Outside the bundle-only gate an account is listed only when something is wrong.
        if (found?.length === 0 && !needsOverageControl(facts)) return [];
        return {
          accountId: id,
          accountName: displayName,
          gaps: found,
          blocking: blockingGaps(found ?? []),
        };
      }),
    };
  }
}

const configureRefusal = (
  { enabled }: Pick<ConnectionFacts, 'enabled'>,
  routed: boolean,
): ReasonCode | null => (enabled || routed ? { code: 'CONNECTION_IN_SERVICE' } : null);

const item = (action: string, refusal: ReasonCode | null) =>
  refusal ? { action, allowed: false, disabledReason: refusal } : { action, allowed: true };

/** Not an update lock: many connections belong to one agreement. */
async function shareAgreement(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM supplier_agreements WHERE id = ${id} FOR SHARE`;
  return tx.supplierAgreement.findUnique({ where: { id } });
}

const optionsOf = (profile: SupplierProfile, region: string | null): Prisma.InputJsonObject => {
  const ref: ProfileRef = { profileId: profile.id, profileVersion: profile.version, region };
  return { ...ref };
};

function assertMode(profile: SupplierProfile, mode: CommercialMode, action: string): void {
  const refusal = connectRefusal(profile);
  if (refusal?.code === 'PROFILE_NOT_CONNECTABLE') throw refused(action, refusal);
  if (mode === 'METERED' || refusal)
    throw invalid(
      'METERED_BELONGS_TO_PROVIDERS',
      'Metered use is connected in the Providers section.',
      { field: 'commercialMode', providerKind: METERED_KINDS[profile.family] },
    );
  if (!profile.commercialModes.includes(mode))
    throw invalid('MODE_NOT_OFFERED', 'This product cannot be registered in this mode.', {
      field: 'commercialMode',
    });
}

/** An empty address means "none yet" and is possible only while access is pending. */
function addressOf(
  profile: SupplierProfile,
  approvedOrigins: readonly string[],
  { region, address, hostLabels }: Target,
  accessMethod: AccessMethod,
  fixtureOrigin: string,
): { region: string | null; baseUrl: string } {
  const pending = accessMethod === 'PORTAL_LOGIN_ONLY';
  if (pending && !region && !address && !hostLabels) return { region: null, baseUrl: '' };
  if (onAgreement(profile)) {
    if (region) throw notAllowed('region');
    if (hostLabels && Object.keys(hostLabels).length > 0) throw notAllowed('hostLabels');
    const wanted = address ?? (approvedOrigins.length === 1 ? approvedOrigins[0] : undefined);
    const origin = wanted?.replace(/\/$/, '').toLowerCase();
    if (
      origin === undefined ||
      !approvedOrigins.includes(origin) ||
      !allowsBaseUrl(profile, null, origin)
    )
      throw notAllowed('address');
    return { region: null, baseUrl: origin };
  }
  if (address) throw notAllowed('address');
  const [only] = profile.regions;
  const id = region ?? (profile.regions.length === 1 && only ? only.id : null);
  const resolved = resolveBaseUrl(profile, id, hostLabels ?? {}, fixtureOrigin);
  if (!resolved.ok)
    throw notAllowed(
      resolved.reason === 'unknown_region'
        ? 'region'
        : resolved.reason === 'fixture_not_local'
          ? 'address'
          : 'hostLabels',
    );
  return { region: id, baseUrl: resolved.baseUrl };
}

const invalid = (code: string, message: string, details: Record<string, unknown>): AppError =>
  AppError.badRequest(code, message, details);
const notAllowed = (field: string): AppError =>
  invalid(
    'ADDRESS_NOT_ALLOWED',
    'The address comes from the supplier profile or the agreement; this one is on neither.',
    { field },
  );
