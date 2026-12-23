// Stores how each request was routed. IDs, verdicts and scores only: no prompt, answer, credential,
// price or cost.
import { Inject, Injectable } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type {
  AppliedPolicyDto,
  AppliedPoolPolicyDto,
  Clock,
  RouteAttempt,
  RoutingCandidateDto,
  RoutingDecisionDto,
} from '@muxai/contracts';
import type { RouteCandidate } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';

const MAX_CANDIDATES = 200;

export interface DecisionInput {
  requestId: string;
  workspaceId: string;
  modelId: string;
  surface: string;
  modelPolicy: AppliedPolicyDto;
  poolPolicies: AppliedPoolPolicyDto[];
  /** In the order they were to be tried, the ineligible ones last. */
  candidates: readonly RoutingCandidateDto[];
  attempts: readonly RouteAttempt[];
  routes: ReadonlyMap<RouteAttempt, RouteCandidate>;
  served: boolean;
}

@Injectable()
export class RoutingDecisionsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async record(input: DecisionInput): Promise<void> {
    const { attempts, candidates, modelPolicy } = input;
    const outcome: RoutingDecisionDto['outcome'] =
      attempts.length === 0 ? 'NO_ROUTE' : input.served ? 'SERVED' : 'FAILED';
    const last = attempts.at(-1);
    const chosen = last && input.routes.get(last);
    await this.prisma.client.supplyRoutingDecision.create({
      data: {
        requestId: input.requestId,
        workspaceId: input.workspaceId,
        modelId: input.modelId,
        surface: input.surface,
        outcome,
        hybridPolicy: modelPolicy.strategy,
        modelPolicyId: modelPolicy.policyId,
        modelPolicyVersion: modelPolicy.version,
        poolPolicies: input.poolPolicies.map((policy) => ({ ...policy })),
        candidates: candidates.slice(0, MAX_CANDIDATES).map((candidate) => ({ ...candidate })),
        omitted: Math.max(0, candidates.length - MAX_CANDIDATES),
        chosenRouteId: last?.routeId ?? null,
        chosenAccountId: last?.supplyAccountId ?? null,
        chosenPoolId: chosen?.source?.poolId ?? null,
        attempts: attempts.length,
        failovers: attempts.filter(
          (attempt, i) => i > 0 && !sameSource(attempt, attempts[i - 1] as RouteAttempt),
        ).length,
        createdAt: this.clock.now(),
      },
    });
  }
}

const sameSource = (a: RouteAttempt, b: RouteAttempt): boolean =>
  a.routeId === b.routeId && a.supplyAccountId === b.supplyAccountId;
