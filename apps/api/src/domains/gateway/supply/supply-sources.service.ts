// Turns the routes of a model into the sources a request may be dispatched to: a capacity-type
// route becomes one candidate per supply account and pool. Metered routes pass through untouched.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, isCapacitySupplyType } from '@muxai/contracts';
import type {
  AgreementView,
  Clock,
  EffectiveUnitCosts,
  RoutingPolicyConfig,
  SupplySourcesResult,
  SupplySourceView,
  SupplySurface,
  SupplyWorkspaceProfile,
} from '@muxai/contracts';
import {
  connectionOf,
  isDedicatedTo,
  supplyRejection,
  type RouteCandidate,
  type SupplyCriteria,
  type SupplyFacts,
} from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';
import type { CatalogModel, CatalogRoute } from '../catalog.service.ts';
import { isContractedKind } from '../provider-kinds.ts';
import { RoutingPoliciesService, type PolicyBook } from './routing-policies.service.ts';
import { SupplyPorts } from './supply-ports.service.ts';

export interface SourceQuery {
  workspaceId: string;
  surface: SupplySurface;
}

export interface ExpandedRoutes {
  routes: CatalogRoute[];
  criteria: SupplyCriteria;
  policies: PolicyBook;
  /** The workspace has capacity of its own and may fall back to shared supply. */
  dedicatedFirst: boolean;
  /** What the workspace may use could not be read, so everything shared is refused for now. */
  profileUnreadable: boolean;
}

type Block = NonNullable<SupplyFacts['blockedBy']>;
const BLOCKING: readonly Block[] = ['INVALID_CONFIGURATION', 'UNSUPPORTED_MODEL'];

const isCapacityRoute = (route: CatalogRoute): boolean =>
  route.source !== undefined && isCapacitySupplyType(route.source.supplyType);

@Injectable()
export class SupplySourcesService {
  private readonly logger = new Logger('SupplySources');

  constructor(
    private readonly ports: SupplyPorts,
    private readonly prisma: PrismaService,
    private readonly policies: RoutingPoliciesService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * What the inventory cannot say leaves its route without facts, and such a route is refused by
   * the eligibility check; the other routes of the model are not affected. Rejects only when the
   * routing policies cannot be read. `book`: other policies than the active ones (preview).
   */
  async expand(
    model: CatalogModel,
    query: SourceQuery,
    book?: PolicyBook,
  ): Promise<ExpandedRoutes> {
    const policies = book ?? (await this.policies.active());
    const criteria: SupplyCriteria = { ...query, at: this.clock.now(), modelId: model.id };
    if (policies.model(model.id).strategy === 'DEDICATED_ONLY') criteria.dedicatedOnly = true;
    const capacityRoutes = model.routes.filter((route) => route.enabled && isCapacityRoute(route));
    const attached = model.routes.filter(
      (route) => route.enabled && !isCapacityRoute(route) && route.source?.agreementId,
    );
    const found =
      capacityRoutes.length > 0 ? await this.sourcesFor(capacityRoutes, criteria) : null;
    // A workspace that takes dedicated capacity only does so for every model.
    const profile = found?.workspace ?? (await this.profileOf(query.workspaceId));
    // When it cannot be read, it may be such a workspace: then metered supply is refused as well.
    const mode = profile?.dedicatedMode ?? (this.ports.directory ? 'DEDICATED_ONLY' : null);
    if (mode === 'DEDICATED_ONLY') criteria.dedicatedOnly = true;
    const blocked = await this.blocked(found?.sources ?? [], model.id);
    const candidates = await Promise.all(
      model.routes.map(async (route) => {
        if (attached.includes(route)) return [await this.withAgreement(route, profile)];
        if (!found || !capacityRoutes.includes(route)) return [route];
        const views = found.sources.filter((view) => view.providerId === route.providerId);
        // Without any account the route stays as it is, so that the refusal can be logged.
        if (views.length === 0) return [route];
        return views.map((view) => {
          const blockedBy = blocked.get(view.accountId);
          const facts: SupplyFacts = {
            workspace: found.workspace,
            agreement: view.agreement,
            view,
            strategy: policies.pool(view.pool.poolId).strategy,
            ...(blockedBy ? { blockedBy } : {}),
            ...(isContractedKind(route.providerKind)
              ? { connection: connectionOf(route, this.env.MUXAI_MODE) }
              : {}),
          };
          const { constraints } = policies.pool(view.pool.poolId).config;
          const keepBack = keepBackOf(constraints, view, criteria.workspaceId);
          return { ...candidateOn(route, view, facts), ...(keepBack ? { keepBack } : {}) };
        });
      }),
    );
    return {
      routes: await this.withCosts(candidates.flat(), criteria),
      criteria,
      policies,
      dedicatedFirst: profile?.dedicatedMode === 'DEDICATED_WITH_SHARED_FALLBACK',
      profileUnreadable: profile === null && this.ports.directory !== null,
    };
  }

  /**
   * The facts of one source as they are now, or why it is refused when it is gone or cannot be
   * read. Between
   * the selection and an attempt an operator may have suspended the account, closed the pool or
   * ended the agreement.
   */
  async refreshed(
    route: RouteCandidate,
    facts: SupplyFacts,
    criteria: SupplyCriteria,
  ): Promise<SupplyFacts | 'agreement_inactive' | 'account_state'> {
    const agreement = await this.agreement(facts.agreement.id);
    if (!agreement) return 'agreement_inactive';
    const { view: before } = facts;
    if (!before) return { ...facts, agreement };
    const found = await this.sourcesFor([route], criteria, [before.accountId]);
    const view = found?.sources.find(
      (source) =>
        source.accountId === before.accountId &&
        source.pool.poolId === before.pool.poolId &&
        source.agreement.id === agreement.id,
    );
    return found && view
      ? { ...facts, workspace: found.workspace, agreement, view }
      : 'account_state';
  }

  /** Accounts that a supplier's answer has shown not to serve the model, until someone looked. */
  private async blocked(
    sources: readonly SupplySourceView[],
    modelId: string,
  ): Promise<Map<string, Block>> {
    if (sources.length === 0) return new Map();
    const rows = await this.prisma.client.supplyIncident.findMany({
      where: {
        accountId: { in: [...new Set(sources.map((source) => source.accountId))] },
        modelId,
        status: { not: 'RESOLVED' },
        failureClass: { in: [...BLOCKING] },
      },
      select: { accountId: true, failureClass: true },
    });
    return new Map(rows.map((row) => [row.accountId ?? '', row.failureClass as Block]));
  }

  /** The agreement as it is now; `null` when it does not exist or cannot be read. */
  async agreement(agreementId: string): Promise<AgreementView | null> {
    try {
      return (await this.ports.directory?.agreement(agreementId)) ?? null;
    } catch (error) {
      this.logger.error(`agreement=${agreementId} not readable: ${describeError(error)}`);
      return null;
    }
  }

  private async sourcesFor(
    routes: readonly Pick<CatalogRoute, 'providerId'>[],
    criteria: SupplyCriteria,
    accountIds?: readonly string[],
  ): Promise<SupplySourcesResult | null> {
    const { directory } = this.ports;
    if (!directory) return null;
    const { modelId, workspaceId, surface, at } = criteria;
    try {
      return await directory.sourcesFor({
        providerIds: [...new Set(routes.map((route) => route.providerId))],
        modelId,
        workspaceId,
        surface,
        at,
        ...(accountIds ? { accountIds } : {}),
      });
    } catch (error) {
      this.logger.error(`model=${modelId} supply sources not readable: ${describeError(error)}`);
      return null;
    }
  }

  private async profileOf(workspaceId: string): Promise<SupplyWorkspaceProfile | null> {
    try {
      return (await this.ports.directory?.workspaceProfile(workspaceId)) ?? null;
    } catch (error) {
      this.logger.error(`supply profile not readable: ${describeError(error)}`);
      return null;
    }
  }

  private async withAgreement(
    route: CatalogRoute,
    workspace: SupplyWorkspaceProfile | null,
  ): Promise<CatalogRoute> {
    const agreement = await this.agreement(route.source?.agreementId ?? '');
    return {
      ...route,
      supply: agreement && workspace ? { agreement, workspace, view: null } : 'unavailable',
    };
  }

  /** One read for all accounts, for this request only: a published rate decides the next one. */
  private async withCosts(
    routes: CatalogRoute[],
    criteria: SupplyCriteria,
  ): Promise<CatalogRoute[]> {
    // Costs are read only for sources that may be used at all.
    const accountOf = (route: CatalogRoute): string | null =>
      route.source?.accountId && !supplyRejection(route.source, route.supply, criteria)
        ? route.source.accountId
        : null;
    const accountIds = [...new Set(routes.flatMap((route) => accountOf(route) ?? []))];
    const costs = await this.costsOf(accountIds, criteria);
    const hybrid = await this.hybridOf(
      routes.flatMap((route) => {
        const accountId = accountOf(route);
        const agreement = route.supply === 'unavailable' ? undefined : route.supply?.agreement;
        const possible =
          accountId !== null &&
          (agreement?.overflowCap ?? null) !== null &&
          costs.get(accountId)?.overflowUnitCosts;
        return possible ? [accountId] : [];
      }),
    );
    return routes.map((route) => {
      const cost = costs.get(accountOf(route) ?? '');
      if (!cost) return route;
      return {
        ...route,
        landedUnitCosts: cost.incrementalUnitCosts,
        planningUnitCosts: cost.unitCosts,
        costRateId: cost.costRateId,
        ...(hybrid.has(accountOf(route) ?? '') && cost.overflowUnitCosts
          ? { overflow: { unitCosts: cost.overflowUnitCosts, costRateId: cost.costRateId } }
          : {}),
      };
    });
  }

  /**
   * Accounts that may go on beyond their bundle at the seller's metered rate. Asked only where the
   * agreement has a cap and a rate is on file. A failed read lets nothing overflow.
   */
  private async hybridOf(accountIds: readonly string[]): Promise<ReadonlySet<string>> {
    const { directory } = this.ports;
    if (!directory || accountIds.length === 0) return new Set();
    try {
      const facts = await directory.overageFacts([...new Set(accountIds)]);
      return new Set(
        [...facts].flatMap(([id, { commercialMode }]) => (commercialMode === 'HYBRID' ? [id] : [])),
      );
    } catch (error) {
      this.logger.error(`overflow facts not readable: ${describeError(error)}`);
      return new Set();
    }
  }

  /** Without a rate a source is not used, so a failed read refuses all of them. */
  private async costsOf(
    accountIds: readonly string[],
    { modelId, at }: SupplyCriteria,
  ): Promise<ReadonlyMap<string, EffectiveUnitCosts>> {
    const { cost } = this.ports;
    if (!cost || accountIds.length === 0) return new Map();
    try {
      return await cost.effectiveUnitCostsOf(accountIds, modelId, at);
    } catch (error) {
      this.logger.error(`model=${modelId} cost rates not readable: ${describeError(error)}`);
      return new Map();
    }
  }
}

/**
 * What the pool's policy keeps back on this account: the pool's share from everyone, the account's
 * own reserve from all but the workspace it is dedicated to. Of two shares the larger one counts.
 */
function keepBackOf(
  constraints: RoutingPolicyConfig['constraints'],
  view: SupplySourceView,
  workspaceId: string,
): RouteCandidate['keepBack'] {
  const { capacityReserveBps = 0, accountReserves } = constraints ?? {};
  const own = isDedicatedTo(view, workspaceId)
    ? undefined
    : accountReserves?.find(({ accountId }) => accountId === view.accountId);
  const bps = Math.max(capacityReserveBps, own?.reserveBps ?? 0);
  const units = own?.reserveUnits;
  if (bps === 0 && !units) return null;
  return {
    ...(bps > 0 ? { bps } : {}),
    ...(units ? { units: { unit: units.unit, amount: BigInt(units.amount) } } : {}),
  };
}

/** The route on one account, its costs still unknown. */
function candidateOn(
  route: CatalogRoute,
  view: SupplySourceView,
  facts: SupplyFacts,
): CatalogRoute {
  return {
    ...route,
    // Fetched for the one source that is used, right before the call.
    credentials: {},
    // A missing credential is one of the reasons of the eligibility check.
    configured: true,
    source: {
      routeId: route.routeId,
      providerId: route.providerId,
      accountId: view.accountId,
      poolId: view.pool.poolId,
      agreementId: view.agreement.id,
      supplyType: route.source?.supplyType ?? view.supplyType,
      costBasis: 'FIXED_CAPACITY',
    },
    supply: facts,
    landedUnitCosts: null,
    costVersionId: null,
    planningUnitCosts: null,
    costRateId: null,
  };
}
