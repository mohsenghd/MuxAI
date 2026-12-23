// Connects the router's attempts on capacity-type sources to the supply ports, and carries out what
// a supplier's refusal demands: holds, suspension and an incident.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type {
  Clock,
  EnforcementHoldCause,
  IncidentInput,
  NormalizedUsage,
  QuotaScope,
  SupplyAccountState,
  SupplyFailureClass,
  TransitionCause,
  UsageEstimate,
} from '@muxai/contracts';
import {
  supplyRejection,
  type RouteCandidate,
  type SupplyCriteria,
  type SupplyExecution,
  type UpstreamError,
} from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { SupplyPorts } from './supply-ports.service.ts';
import { SupplySourcesService } from './supply-sources.service.ts';

const INCIDENT_CODES: Partial<Record<SupplyFailureClass, string>> = {
  AUTHENTICATION: 'authentication_failed',
  POLICY_RESTRICTION: 'policy_restriction',
  SUBSCRIPTION_EXPIRED: 'subscription_expired',
  INVALID_CONFIGURATION: 'invalid_configuration',
  UNSUPPORTED_MODEL: 'unsupported_model',
};

const milliseconds = (seconds: number): number => Math.ceil(seconds * 1_000);

@Injectable()
export class SupplyAttemptsService {
  private readonly logger = new Logger('SupplyAttempts');

  constructor(
    private readonly ports: SupplyPorts,
    private readonly sources: SupplySourcesService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** `null` = the supply domain is not there; the router then skips capacity-type sources. */
  execution(input: {
    requestId: string;
    criteria: SupplyCriteria;
    estimate: UsageEstimate;
    countedUsage: () => NormalizedUsage;
  }): SupplyExecution | null {
    const { directory, capacity } = this.ports;
    if (!directory || !capacity) return null;
    const { requestId, criteria, estimate, countedUsage } = input;
    return {
      capacity,
      credentialsOf: (accountId) => directory.credentialsOf(accountId),
      modelId: criteria.modelId,
      workspaceId: criteria.workspaceId,
      estimate: {
        requests: 1,
        inputTokens: estimate.inputTokens,
        maxOutputTokens: estimate.maxOutputTokens,
        ...(estimate.images ? { images: estimate.images } : {}),
        ...(estimate.audioSeconds ? { audioMs: milliseconds(estimate.audioSeconds) } : {}),
        ...(estimate.videoSeconds ? { videoMs: milliseconds(estimate.videoSeconds) } : {}),
      },
      countedUsage,
      recheck: async (route) => {
        if (!route.supply || route.supply === 'unavailable')
          return { reason: 'agreement_inactive' };
        const agreement = await this.sources.agreement(route.supply.agreement.id);
        if (!agreement) return { reason: 'agreement_inactive' };
        return supplyRejection(
          route.source,
          { ...route.supply, agreement },
          { ...criteria, at: this.clock.now() },
        );
      },
      onRefused: (route, reason) =>
        this.logger.warn(`request=${requestId} ${describe(route)} skipped: ${reason}`),
      onError: (route, what, error) =>
        this.logger.error(
          `request=${requestId} ${describe(route)} could not ${what}: ${describeError(error)}`,
        ),
      onFailure: (route, failureClass, failure) =>
        this.enforce(requestId, route, failureClass, failure),
    };
  }

  /** Every step is tried whatever happens to the others: one of them is enough to stop routing. */
  private async enforce(
    requestId: string,
    route: RouteCandidate,
    failureClass: SupplyFailureClass,
    failure: UpstreamError | null,
  ): Promise<void> {
    const code = INCIDENT_CODES[failureClass];
    const accountId = route.source?.accountId;
    if (!code || !accountId) return;
    const agreementId = route.source?.agreementId ?? null;
    const detail = failure?.detail ?? 'the credential of the account could not be read';
    const incident: IncidentInput = {
      accountId,
      agreementId,
      providerId: route.providerId,
      failureClass,
      code,
      detail,
      requestId,
    };
    const incidentId = await this.step(route, 'open an incident', async () =>
      this.ports.health?.openIncident(incident),
    );
    const suspend = (to: SupplyAccountState, kind: TransitionCause['kind']): Promise<unknown> =>
      this.step(route, `move the account to ${to}`, async () =>
        this.ports.directory?.transition(accountId, to, {
          kind,
          actorUserId: null,
          reason: code,
          ...(incidentId ? { incidentId } : {}),
          metadata: { requestId },
        }),
      );

    if (failureClass === 'SUBSCRIPTION_EXPIRED') {
      await suspend('EXPIRED', 'expiry');
      return;
    }
    if (failureClass !== 'AUTHENTICATION' && failureClass !== 'POLICY_RESTRICTION') return;

    const cause: EnforcementHoldCause = failureClass;
    // A wrong credential concerns the account; the engine widens the hold when a second account of
    // the same scope fails too. A restriction concerns everything the supplier counts together.
    const facts = route.supply === 'unavailable' ? undefined : route.supply;
    const scopes: [QuotaScope, string][] = [['ACCOUNT', accountId]];
    if (failureClass === 'POLICY_RESTRICTION') {
      for (const id of facts?.view?.quotaGroupIds ?? []) scopes.push(['QUOTA_GROUP', id]);
      if (agreementId) scopes.push(['AGREEMENT', agreementId]);
    }
    for (const [scope, scopeId] of scopes) {
      await this.step(route, `place a hold on ${scope} ${scopeId}`, async () =>
        this.ports.capacity?.placeHold({
          scope,
          scopeId,
          cause,
          originAccountId: accountId,
          ...(incidentId ? { incidentId } : {}),
          detail,
        }),
      );
    }
    await suspend('SUSPENDED', 'enforcement');
  }

  private async step<T>(
    route: RouteCandidate,
    what: string,
    action: () => Promise<T>,
  ): Promise<T | null> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        if (attempt > 0) {
          this.logger.error(`${describe(route)} could not ${what}: ${describeError(error)}`);
          return null;
        }
      }
    }
  }
}

const describe = (route: RouteCandidate): string =>
  `route=${route.routeId} account=${route.source?.accountId ?? '-'} pool=${route.source?.poolId ?? '-'}`;
