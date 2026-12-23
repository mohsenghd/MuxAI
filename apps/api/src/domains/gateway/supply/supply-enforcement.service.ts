// What a supplier's refusal demands, whether a request or a connection check ran into it: an
// incident, holds and suspension. Nothing here is ever undone by a program.
import { Injectable, Logger } from '@nestjs/common';
import type {
  EnforcementHoldCause,
  QuotaScope,
  SupplyAccountState,
  SupplyFailureClass,
  TransitionCause,
} from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { SupplyIncidentsService } from './supply-incidents.service.ts';
import { SupplyPorts } from './supply-ports.service.ts';

/** The other classes are part of normal operation: the breaker and the quota engine handle them. */
const INCIDENT_CODES: Partial<Record<SupplyFailureClass, string>> = {
  AUTHENTICATION: 'authentication_failed',
  POLICY_RESTRICTION: 'policy_restriction',
  SUBSCRIPTION_EXPIRED: 'subscription_expired',
  INVALID_CONFIGURATION: 'invalid_configuration',
  UNSUPPORTED_MODEL: 'unsupported_model',
};
/** They say something about the account and one model, not about the account as a whole. */
const PER_MODEL: readonly SupplyFailureClass[] = ['INVALID_CONFIGURATION', 'UNSUPPORTED_MODEL'];

export interface FailedSource {
  accountId: string;
  agreementId: string | null;
  providerId: string;
  quotaGroupIds: readonly string[];
  /** `null` = a connection check. */
  modelId: string | null;
  requestId?: string;
}

@Injectable()
export class SupplyEnforcementService {
  private readonly logger = new Logger('SupplyEnforcement');

  constructor(
    private readonly ports: SupplyPorts,
    private readonly incidents: SupplyIncidentsService,
  ) {}

  /**
   * Every step is tried whatever happens to the others: one of them is enough to stop routing.
   * `detail` null = the stored credential could not be read, so nothing was sent at all.
   */
  async enforce(
    source: FailedSource,
    failureClass: SupplyFailureClass,
    detail: string | null,
  ): Promise<void> {
    const { accountId, agreementId, providerId, requestId } = source;
    const unreadable = failureClass === 'INVALID_CONFIGURATION' && detail === null;
    const code = unreadable ? 'credential_unreadable' : INCIDENT_CODES[failureClass];
    if (!code || !accountId) return;
    const text = detail ?? 'the credential of the account could not be read';
    const incidentId = await this.step(source, 'open an incident', () =>
      this.incidents.open({
        accountId,
        agreementId,
        providerId,
        failureClass,
        code,
        detail: text,
        modelId: PER_MODEL.includes(failureClass) && !unreadable ? source.modelId : null,
        ...(requestId ? { requestId } : {}),
      }),
    );
    const move = (to: SupplyAccountState, kind: TransitionCause['kind']): Promise<unknown> =>
      this.step(source, `move the account to ${to}`, async () =>
        this.ports.directory?.transition(accountId, to, {
          kind,
          actorUserId: null,
          reason: code,
          ...(incidentId ? { incidentId } : {}),
          metadata: requestId ? { requestId } : {},
        }),
      );

    if (failureClass === 'SUBSCRIPTION_EXPIRED') {
      await move('EXPIRED', 'expiry');
      return;
    }
    if (failureClass !== 'AUTHENTICATION' && failureClass !== 'POLICY_RESTRICTION') return;

    const cause: EnforcementHoldCause = failureClass;
    // A wrong credential concerns the account; the engine widens the hold when a second account of
    // the same scope fails too. A restriction concerns everything the supplier counts together.
    const scopes: [QuotaScope, string][] = [['ACCOUNT', accountId]];
    if (failureClass === 'POLICY_RESTRICTION') {
      for (const id of source.quotaGroupIds) scopes.push(['QUOTA_GROUP', id]);
      if (agreementId) scopes.push(['AGREEMENT', agreementId]);
    }
    for (const [scope, scopeId] of scopes) {
      await this.step(source, `place a hold on ${scope} ${scopeId}`, async () =>
        this.ports.capacity?.placeHold({
          scope,
          scopeId,
          cause,
          originAccountId: accountId,
          ...(incidentId ? { incidentId } : {}),
          detail: text,
        }),
      );
    }
    await move('SUSPENDED', 'enforcement');
  }

  private async step<T>(
    { accountId }: FailedSource,
    what: string,
    action: () => Promise<T>,
  ): Promise<T | null> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        if (attempt > 0) {
          this.logger.error(`account=${accountId} could not ${what}: ${describeError(error)}`);
          return null;
        }
      }
    }
  }
}
