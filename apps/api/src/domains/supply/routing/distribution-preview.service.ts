// Where the next hundred requests would go. Each one is ordered by the router's own planner; what it
// would use up is subtracted from a copy of the figures, never from the figures. Nothing is
// reserved, sent, stored or counted, and the turns of the pools are read once and counted here.
import { Inject, Injectable } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type {
  Clock,
  DistributionPreviewDto,
  PreviewDistribution,
  RouteRefusalReason,
  RoutingCandidateDto,
} from '@muxai/contracts';
import type { RouteCandidate } from '@muxai/gateway';
import { isDemoProvider } from '../../gateway/catalog.service.ts';
import { capacityEstimate } from '../../gateway/supply/capacity-estimate.ts';
import { afterRequest, roomOn } from '../../gateway/supply/capacity-room.ts';
import { RoutingPoliciesService } from '../../gateway/supply/routing-policies.service.ts';
import { SupplyPlannerService } from '../../gateway/supply/supply-planner.service.ts';
import { PoliciesService } from './policies.service.ts';
import { SimulatorService } from './simulator.service.ts';

type Row = DistributionPreviewDto['rows'][number];

/** Equal metered routes are shuffled for a real request; this spreads them as evenly, repeatably. */
const GOLDEN = 0.618_033_988_75;

@Injectable()
export class DistributionPreviewService {
  constructor(
    private readonly simulator: SimulatorService,
    private readonly planner: SupplyPlannerService,
    private readonly active: RoutingPoliciesService,
    private readonly policies: PoliciesService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async preview(input: PreviewDistribution): Promise<DistributionPreviewDto> {
    const { requests, policyId, modelId } = input;
    const book = policyId ? await this.active.with(await this.policies.find(policyId)) : undefined;
    const { marginGuard, ...request } = await this.simulator.planInput(input, book);
    const measured = await this.planner.measure(request, true);
    const estimate = capacityEstimate(request.estimate);

    const turns = new Map<string, number>();
    const cursor = async (key: string): Promise<number> => {
      const turn = turns.get(key) ?? (await this.planner.peek(key));
      turns.set(key, turn + 1);
      return turn;
    };
    let shuffled = 0;
    const random = (): number => (shuffled += GOLDEN) % 1;

    let capacity = measured.capacity;
    let first: readonly RoutingCandidateDto[] = [];
    let candidateOf: ReadonlyMap<RouteCandidate, RoutingCandidateDto> = new Map();
    let applied: Pick<DistributionPreviewDto, 'modelPolicy' | 'poolPolicies'> | null = null;
    /** Would refuse this very moment, although eligible. */
    const refusedNow = new Map<RouteCandidate, RouteRefusalReason>();
    const counts = new Map<RouteCandidate, { requests: number; beyondBundle: number }>();
    const ranOut = new Map<RouteCandidate, NonNullable<Row['ranOut']>>();
    let unplaced = 0;

    for (let i = 0; i < requests; i += 1) {
      const plan = await this.planner.arrange(
        request,
        { ...measured, capacity },
        { cursor, random },
      );
      if (!applied) {
        applied = { modelPolicy: plan.modelPolicy, poolPolicies: plan.poolPolicies };
        first = plan.candidates;
        candidateOf = plan.candidateOf;
        for (const route of plan.routes) {
          const reason = await this.simulator.refusal(route, input, request.estimate);
          if (reason) refusedNow.set(route, reason);
        }
      }
      for (const [route, { eligible, reason }] of plan.candidateOf) {
        const before = candidateOf.get(route)?.eligible && !refusedNow.has(route);
        if (before && !eligible && reason && !ranOut.has(route))
          ranOut.set(route, { afterRequests: i, reason });
      }
      let placed = false;
      for (const route of plan.routes) {
        if (refusedNow.has(route)) continue;
        const accountId = route.source?.accountId ?? null;
        const room =
          accountId === null
            ? 'fits'
            : roomOn(capacity.get(accountId), estimate, Boolean(route.overflow));
        if (room === 'full') {
          if (!ranOut.has(route)) ranOut.set(route, { afterRequests: i, reason: 'capacity' });
          continue;
        }
        const count = counts.get(route) ?? { requests: 0, beyondBundle: 0 };
        count.requests += 1;
        if (room === 'beyond') count.beyondBundle += 1;
        counts.set(route, count);
        if (accountId !== null) capacity = afterRequest(capacity, accountId, estimate);
        placed = true;
        break;
      }
      if (!placed) unplaced += 1;
    }

    const names = await this.simulator.names(first.map(({ providerId }) => providerId));
    const routeOf = new Map([...candidateOf].map(([route, dto]) => [dto, route]));
    const rows = first.map((entry): Row => {
      const route = routeOf.get(entry);
      const provider = names.providers.get(entry.providerId);
      const view = route?.supply && route.supply !== 'unavailable' ? route.supply.view : null;
      const count = (route && counts.get(route)) ?? { requests: 0, beyondBundle: 0 };
      const reason = entry.reason ?? (route && refusedNow.get(route)) ?? null;
      return {
        routeId: entry.routeId,
        providerId: entry.providerId,
        providerName: provider?.name ?? null,
        accountId: entry.accountId,
        accountName: names.accounts.get(entry.accountId ?? '') ?? null,
        poolId: entry.poolId,
        supplyType: entry.supplyType,
        synthetic: provider ? isDemoProvider(provider) : false,
        weight: view?.pool.weight ?? null,
        standby: view?.pool.weight === 0,
        ...count,
        shareBps: Math.round((count.requests * 10_000) / requests),
        excluded: reason && { reason, clause: entry.clause, margin: entry.margin ?? null },
        ranOut: (route && ranOut.get(route)) ?? null,
      };
    });
    return {
      modelId,
      requests,
      unplaced,
      modelPolicy: applied?.modelPolicy ?? { policyId: null, version: null, strategy: '' },
      poolPolicies: applied?.poolPolicies ?? [],
      marginGuard,
      rows: rows.sort(
        (a, b) =>
          Number(a.excluded !== null) - Number(b.excluded !== null) || b.requests - a.requests,
      ),
      basis: 'SEQUENTIAL_FROM_CURRENT_STATE',
      measuredAt: this.clock.now().toISOString(),
    };
  }
}
