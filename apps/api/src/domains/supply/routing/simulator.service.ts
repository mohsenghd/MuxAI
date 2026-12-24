// What would happen to a request, by the code that serves requests. Reserves, sends and stores
// nothing: the capacity engine is asked with `dryRun`, and the cursors are only read.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppError, CLOCK, DIRECTORY_PORT } from '@muxai/contracts';
import type {
  Clock,
  DirectoryPort,
  PreviewRoutingPolicy,
  RouteRefusalReason,
  RoutingPlanDto,
  RoutingPreviewDto,
  SimulateRouting,
  SupplySourceRef,
  UnitPrices,
  UsageEstimate,
} from '@muxai/contracts';
import { predictDistribution, routeStateKey, UNIT_KEYS, type RouteCandidate } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { CatalogService, isDemoProvider } from '../../gateway/catalog.service.ts';
import { RouteStateService } from '../../gateway/state/route-state.service.ts';
import { capacityEstimate } from '../../gateway/supply/capacity-estimate.ts';
import {
  RoutingPoliciesService,
  type PolicyBook,
} from '../../gateway/supply/routing-policies.service.ts';
import {
  SupplyPlannerService,
  type PlanInput,
} from '../../gateway/supply/supply-planner.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';
import { SupplySourcesService } from '../../gateway/supply/supply-sources.service.ts';
import { PoliciesService } from './policies.service.ts';
import { refused } from './support.ts';

const PREDICTED_REQUESTS = 100;

@Injectable()
export class SimulatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: CatalogService,
    private readonly sources: SupplySourcesService,
    private readonly planner: SupplyPlannerService,
    private readonly state: RouteStateService,
    private readonly active: RoutingPoliciesService,
    private readonly policies: PoliciesService,
    private readonly ports: SupplyPorts,
    @Inject(DIRECTORY_PORT) private readonly workspaces: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async preview(id: string, input: PreviewRoutingPolicy): Promise<RoutingPreviewDto> {
    const draft = await this.policies.find(id);
    const modelId =
      input.modelId ??
      (draft.scope === 'MODEL' ? draft.scopeId : await this.firstModelOf(draft.scopeId, input));
    if (modelId === null) throw refused('preview', { code: 'POOL_SERVES_NO_MODEL' });
    if (draft.scope === 'MODEL' && modelId !== draft.scopeId) {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        'modelId: a model policy can only be tried with its own model.',
      );
    }
    const request = { ...input, modelId };
    const [current, proposed, blockedBy] = await Promise.all([
      this.simulate(request),
      this.simulate(request, await this.active.with(draft)),
      this.policies.activationProblem(draft),
    ]);
    return { modelId, current, proposed, blockedBy };
  }

  /** The lowest ID among the models that an account of the pool with routing enabled serves. */
  private async firstModelOf(
    poolId: string,
    { workspaceId, surface }: PreviewRoutingPolicy,
  ): Promise<string | null> {
    const { directory } = this.ports;
    if (!directory) return null;
    for (const { modelId, providerIds } of await this.catalog.capacityModels()) {
      const at = this.clock.now();
      const input = { providerIds, modelId, workspaceId, surface, at };
      // The directory leaves out accounts and pools that do not offer the model.
      const { sources } = await directory.sourcesFor(input);
      const serves = sources.some(
        ({ pool, routingEnabled }) =>
          pool.poolId === poolId && pool.memberEnabled && routingEnabled,
      );
      if (serves) return modelId;
    }
    return null;
  }

  /** What the router would be given for this request. Reads only. */
  async planInput(
    input: SimulateRouting,
    book?: PolicyBook,
  ): Promise<PlanInput & { marginGuard: RoutingPlanDto['marginGuard'] }> {
    const { modelId, workspaceId, surface, inputTokens, maxOutputTokens } = input;
    const [workspace, model] = await Promise.all([
      this.workspaces.getWorkspace(workspaceId),
      this.catalog.findModel(modelId),
    ]);
    if (!workspace) throw AppError.notFound('Workspace not found');
    if (!model) throw AppError.notFound('Model not found');
    const estimate: UsageEstimate = { inputTokens, maxOutputTokens };
    const [expanded, prices] = await Promise.all([
      this.sources.expand(model, { workspaceId, surface }, book),
      this.pricesOf(modelId, workspaceId),
    ]);
    return {
      expanded,
      required: [],
      contextTokens: inputTokens + maxOutputTokens,
      estimate,
      maxLandedUnitCosts: prices?.maxLandedUnitCosts ?? null,
      unitPrices: prices?.unitPrices ?? null,
      marginGuard: prices ? 'applied' : 'unknown',
    };
  }

  async simulate(input: SimulateRouting, book?: PolicyBook): Promise<RoutingPlanDto> {
    const { marginGuard, ...request } = await this.planInput(input, book);
    const plan = await this.planner.plan(request, { dry: true });
    await Promise.all(
      plan.routes.map(async (route) => {
        const entry = plan.candidateOf.get(route);
        if (entry) entry.skipped = await this.refusal(route, input, request.estimate);
      }),
    );
    const names = await this.names(plan.candidates.map(({ providerId }) => providerId));
    const factsBy = new Map([...plan.candidateOf].map(([route, dto]) => [dto, route]));
    return {
      modelPolicy: plan.modelPolicy,
      poolPolicies: plan.poolPolicies,
      candidates: plan.candidates.map((entry) => {
        const route = factsBy.get(entry);
        const facts = route && plan.facts.get(route);
        const provider = names.providers.get(entry.providerId);
        return {
          ...entry,
          providerName: provider?.name ?? null,
          accountName: names.accounts.get(entry.accountId ?? '') ?? null,
          utilizationBps: facts?.utilizationBps ?? null,
          remainingRequests: facts?.remainingRequests ?? null,
          inFlight: facts?.inFlight ?? 0,
          latencyMs: facts?.latencyMs ?? null,
          recentAttempts: facts?.samples ?? 0,
          recentFailures: facts?.failures ?? 0,
          termEndsAt: facts?.termEndsAt ? new Date(facts.termEndsAt).toISOString() : null,
          synthetic: provider ? isDemoProvider(provider) : false,
        };
      }),
      distribution: plan.pools.flatMap(({ group, strategy, options }) =>
        [...predictDistribution(group.members, strategy, options, PREDICTED_REQUESTS).counts].map(
          ([accountId, requests]) => ({ poolId: group.poolId, accountId, requests }),
        ),
      ),
      marginGuard,
      routable: plan.candidates.some(({ eligible, skipped }) => eligible && skipped === null),
    };
  }

  /** Whether the source would refuse this very moment, although it is eligible. */
  async refusal(
    route: RouteCandidate,
    { modelId, workspaceId }: SimulateRouting,
    estimate: UsageEstimate,
  ): Promise<RouteRefusalReason | null> {
    const key = routeStateKey(route);
    const state = (await this.state.snapshot([key])).get(key);
    if (state?.pausedUntil) return 'paused';
    if (route.maxConcurrency !== null && (state?.inFlight ?? 0) >= route.maxConcurrency)
      return 'busy';
    if (route.source?.costBasis !== 'FIXED_CAPACITY') return null;
    const { capacity } = this.ports;
    if (!capacity) return 'capacity';
    const answer = await capacity.reserve({
      source: route.source satisfies SupplySourceRef,
      requestId: `simulation-${randomUUID()}`,
      attempt: 0,
      modelId,
      workspaceId,
      estimate: capacityEstimate(estimate),
      holdForMs: route.totalTimeoutMs,
      ...(route.overflow ? { overflow: route.overflow } : {}),
      ...(route.keepBack ? { keepBack: route.keepBack } : {}),
      dryRun: true,
    });
    return answer.ok ? null : answer.reason;
  }

  /**
   * The strictest limit that can apply to the workspace: its own price list, or else the public
   * and reseller lists. The real one comes with the authorization of a request.
   */
  private async pricesOf(
    modelId: string,
    workspaceId: string,
  ): Promise<{ maxLandedUnitCosts: UnitPrices; unitPrices: UnitPrices } | null> {
    const all = (await this.ports.priceLimits?.limits([modelId])) ?? [];
    const own = all.filter((limit) => limit.scope === 'WORKSPACE');
    const limits = own.filter((limit) => limit.workspaceId === workspaceId);
    const applicable = limits.length > 0 ? limits : all.filter((limit) => !own.includes(limit));
    if (applicable.length === 0) return null;
    return {
      maxLandedUnitCosts: lowest(applicable.map((limit) => limit.maxLandedUnitCosts)),
      // The limit is the price less the target margin, rounded down; this undoes it.
      unitPrices: lowest(
        applicable.map(({ maxLandedUnitCosts, targetMarginBps }) =>
          scaled(maxLandedUnitCosts, 10_000n, BigInt(Math.max(1, 10_000 - targetMarginBps))),
        ),
      ),
    };
  }

  async names(providerIds: string[]) {
    const [providers, accounts] = await Promise.all([
      this.prisma.client.gatewayProvider.findMany({
        where: { id: { in: [...new Set(providerIds)] } },
        select: { id: true, name: true, kind: true, options: true },
      }),
      this.ports.directory?.accountSummaries(),
    ]);
    return {
      providers: new Map(providers.map((provider) => [provider.id, provider])),
      accounts: new Map(accounts?.map((account) => [account.id, account.displayName])),
    };
  }
}

const mapPrices = (value: (key: (typeof UNIT_KEYS)[number]) => bigint | undefined): UnitPrices =>
  Object.fromEntries(
    UNIT_KEYS.flatMap((key) => {
      const amount = value(key);
      return amount === undefined ? [] : [[key, amount]];
    }),
  ) as unknown as UnitPrices;

const scaled = (prices: UnitPrices, by: bigint, over: bigint): UnitPrices =>
  mapPrices((key) => (prices[key] === undefined ? undefined : (prices[key] * by) / over));

/** Per unit; a unit that one list does not price is not priced. */
const lowest = (all: UnitPrices[]): UnitPrices =>
  mapPrices((key) =>
    all
      .map((prices) => prices[key])
      .reduce((a, b) => (a === undefined || b === undefined ? undefined : a < b ? a : b)),
  );
