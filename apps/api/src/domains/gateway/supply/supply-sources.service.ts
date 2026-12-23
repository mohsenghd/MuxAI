// Turns the routes of a model into the sources a request may be dispatched to: a capacity-type
// route becomes one candidate per supply account and pool. Metered routes pass through untouched.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, isCapacitySupplyType } from '@muxai/contracts';
import type {
  AgreementView,
  Clock,
  EffectiveUnitCosts,
  SupplySourcesResult,
  SupplySourceView,
  SupplySurface,
  SupplyWorkspaceProfile,
} from '@muxai/contracts';
import { supplyRejection, type SupplyCriteria } from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import type { CatalogModel, CatalogRoute } from '../catalog.service.ts';
import { SupplyPorts } from './supply-ports.service.ts';

export interface SourceQuery {
  workspaceId: string;
  surface: SupplySurface;
}

export interface ExpandedRoutes {
  routes: CatalogRoute[];
  criteria: SupplyCriteria;
}

const isCapacityRoute = (route: CatalogRoute): boolean =>
  route.source !== undefined && isCapacitySupplyType(route.source.supplyType);

@Injectable()
export class SupplySourcesService {
  private readonly logger = new Logger('SupplySources');

  constructor(
    private readonly ports: SupplyPorts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Never rejects. Whatever cannot be read leaves its route without facts, and such a route is
   * refused by the eligibility check; the other routes of the model are not affected.
   */
  async expand(model: CatalogModel, query: SourceQuery): Promise<ExpandedRoutes> {
    const criteria: SupplyCriteria = { ...query, at: this.clock.now(), modelId: model.id };
    const capacityRoutes = model.routes.filter((route) => route.enabled && isCapacityRoute(route));
    const attached = model.routes.filter(
      (route) => route.enabled && !isCapacityRoute(route) && route.source?.agreementId,
    );
    if (capacityRoutes.length === 0 && attached.length === 0) {
      return { routes: model.routes, criteria };
    }

    const found =
      capacityRoutes.length > 0 ? await this.sourcesFor(capacityRoutes, criteria) : null;
    if (found?.workspace.dedicatedMode === 'DEDICATED_ONLY') criteria.dedicatedOnly = true;
    const profile =
      found?.workspace ?? (attached.length > 0 ? await this.profileOf(query.workspaceId) : null);
    const routes = await Promise.all(
      model.routes.map(async (route) => {
        if (attached.includes(route)) return [await this.withAgreement(route, profile)];
        if (!found || !capacityRoutes.includes(route)) return [route];
        const views = found.sources.filter((view) => view.providerId === route.providerId);
        // Without any account the route stays as it is, so that the refusal can be logged.
        if (views.length === 0) return [route];
        return Promise.all(
          views.map((view) => this.candidate(route, view, found.workspace, criteria)),
        );
      }),
    );
    return { routes: routes.flat(), criteria };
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
    routes: readonly CatalogRoute[],
    criteria: SupplyCriteria,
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

  private async candidate(
    route: CatalogRoute,
    view: SupplySourceView,
    workspace: SupplyWorkspaceProfile,
    criteria: SupplyCriteria,
  ): Promise<CatalogRoute> {
    const candidate: CatalogRoute = {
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
      supply: { workspace, agreement: view.agreement, view },
      landedUnitCosts: null,
      costVersionId: null,
      planningUnitCosts: null,
      costRateId: null,
    };
    // Costs are read only for sources that may be used at all.
    if (supplyRejection(candidate.source, candidate.supply, criteria)) return candidate;
    const costs = await this.costsOf(view.accountId, criteria);
    if (!costs) return candidate;
    return {
      ...candidate,
      landedUnitCosts: costs.incrementalUnitCosts,
      planningUnitCosts: costs.unitCosts,
      costRateId: costs.costRateId,
    };
  }

  private async costsOf(
    accountId: string,
    { modelId, at }: SupplyCriteria,
  ): Promise<EffectiveUnitCosts | null> {
    try {
      return (await this.ports.cost?.effectiveUnitCosts(accountId, modelId, at)) ?? null;
    } catch (error) {
      this.logger.error(`account=${accountId} cost rate not readable: ${describeError(error)}`);
      return null;
    }
  }
}
