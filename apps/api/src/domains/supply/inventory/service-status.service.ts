// Why an account serves nothing now, and what to do about it. Built on the conditions of the
// economics overview, which are those of the router; what is added is about the connection and the
// capacity of the account. Decides nothing: the router decides per request.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  SUPPLY_CAPACITY_PORT,
  type AvailabilityView,
  type ReasonCode,
  type SupplyAccountServiceDto,
  type SupplyAccountState,
  type SupplyCapacityPort,
  type SupplyIneligibilityReason,
  type SupplyNotInServiceReason,
  type SupplyRemediation,
} from '@muxai/contracts';
import { notInServiceReasons } from '../economics/in-service.ts';
import { ServiceFactsLookup } from '../economics/service-facts.ts';
import {
  callRefusal,
  ConnectionLookup,
  isPending,
  serviceRefusal,
  type ConnectionFacts,
} from './connection-facts.ts';
import { SupplyDirectoryService } from './directory.service.ts';
import { blockingGaps, gapsIn, OverageControlService } from './overage-control.service.ts';
import { InventoryWork } from './support.ts';

type Entry = SupplyAccountServiceDto['reasons'][number];
type TargetType = Entry['target']['type'];
type Code = SupplyIneligibilityReason;

const REMEDIES: Record<Code, [SupplyRemediation, TargetType]> = {
  PENDING_TECHNICAL_ACCESS: ['ASK_SELLER_FOR_TECHNICAL_ACCESS', 'CONNECTION'],
  PROFILE_NOT_PERMITTED: ['USE_ANOTHER_PRODUCT', 'CONNECTION'],
  AGREEMENT_NOT_APPROVED: ['APPROVE_AGREEMENT', 'AGREEMENT'],
  AGREEMENT_SUSPENDED: ['REVIEW_AND_REAPPROVE_AGREEMENT', 'AGREEMENT'],
  AGREEMENT_NOT_VALID_NOW: ['FIX_AGREEMENT_DATES', 'AGREEMENT'],
  ADDRESS_NOT_APPROVED: ['APPROVE_ADDRESS', 'AGREEMENT'],
  OVERFLOW_NOT_AUTHORIZED: ['AUTHORIZE_OVERFLOW_OR_CHANGE_MODE', 'AGREEMENT'],
  CREDENTIAL_MISSING: ['STORE_CREDENTIAL', 'ACCOUNT'],
  NOT_VERIFIED: ['VERIFY_CONNECTION', 'ACCOUNT'],
  NO_CURRENT_TERM: ['RECORD_TERM', 'ACCOUNT'],
  NO_QUOTA_DEFINED: ['DEFINE_QUOTA', 'QUOTA'],
  OVERAGE_CONTROL: ['CLOSE_OVERAGE_GAPS', 'QUOTA'],
  NO_PLANNING_RATE: ['SET_PLANNING_RATE', 'RATE'],
  NO_ENABLED_MODEL: ['MAP_MODEL', 'CONNECTION'],
  CONNECTION_DISABLED: ['ENABLE_CONNECTION', 'CONNECTION'],
  ENFORCEMENT_HOLD: ['REVIEW_HOLD', 'HOLD'],
  ACCOUNT_STATE: ['ACTIVATE_ACCOUNT', 'ACCOUNT'],
  NO_ACTIVE_POOL: ['ADD_TO_ACTIVE_POOL', 'POOL'],
  ROUTING_OFF: ['ENABLE_ROUTING', 'ACCOUNT'],
  QUOTA_STALE: ['SYNC_OR_CONFIRM_USAGE', 'QUOTA'],
  QUOTA_USED_UP: ['WAIT_FOR_RESET', 'QUOTA'],
  CONCURRENCY_FULL: ['WAIT_FOR_RUNNING_REQUESTS', 'ACCOUNT'],
};
/** The order to work through them. */
const ORDER = Object.keys(REMEDIES) as Code[];

const BY_STATE: Partial<Record<SupplyAccountState, SupplyRemediation>> = {
  QUOTA_EXHAUSTED: 'WAIT_FOR_RESET',
  AWAITING_RESET: 'WAIT_FOR_RESET',
  EXPIRED: 'RECORD_TERM',
  SUSPENDED: 'REVIEW_AND_RESUME_ACCOUNT',
  DISABLED: 'REVIEW_AND_RESUME_ACCOUNT',
  MAINTENANCE: 'REVIEW_AND_RESUME_ACCOUNT',
  DEGRADED: 'REVIEW_AND_RESUME_ACCOUNT',
};
/** These pass or only narrow what is taken; with any other reason no new request arrives. */
const STILL_TAKING: readonly Code[] = ['CONCURRENCY_FULL', 'NOT_VERIFIED', 'NO_PLANNING_RATE'];

@Injectable()
export class ServiceStatusService {
  constructor(
    private readonly work: InventoryWork,
    private readonly directory: SupplyDirectoryService,
    private readonly connections: ConnectionLookup,
    private readonly overage: OverageControlService,
    private readonly facts: ServiceFactsLookup,
    @Optional() @Inject(SUPPLY_CAPACITY_PORT) private readonly capacity?: SupplyCapacityPort,
  ) {}

  async of(accountId: string): Promise<SupplyAccountServiceDto> {
    const now = this.work.now();
    const [summary] = await this.directory.accountSummaries([accountId]);
    if (!summary) throw AppError.notFound();
    const { providerId, agreementId, state } = summary;
    const [agreement, facts, connection, models, account, view] = await Promise.all([
      this.directory.agreement(agreementId),
      this.facts.of([summary], now),
      this.connections.one(this.work.db, providerId),
      this.work.db.providerRoute.count({ where: { providerId, enabled: true } }),
      this.work.db.supplyAccount.findUniqueOrThrow({
        where: { id: accountId },
        select: { credentialId: true, lastVerificationOk: true, attestedAt: true },
      }),
      this.availability(accountId),
    ]);
    const found = new Map<Code, ReasonCode['params']>();
    for (const reason of notInServiceReasons(summary, agreement, view, now, facts.get(accountId)))
      found.set(reason satisfies SupplyNotInServiceReason, undefined);
    if (found.has('ACCOUNT_STATE')) found.set('ACCOUNT_STATE', { state });
    if (isPending(connection)) found.set('PENDING_TECHNICAL_ACCESS', undefined);
    else {
      if (account.credentialId === null) found.set('CREDENTIAL_MISSING', undefined);
      else if (account.lastVerificationOk !== true)
        found.set(
          'NOT_VERIFIED',
          account.attestedAt ? { attestedAt: account.attestedAt.toISOString() } : undefined,
        );
    }
    addConnection(found, connection);
    if (models === 0) found.set('NO_ENABLED_MODEL', undefined);
    addCapacity(found, view);

    let warnings: SupplyAccountServiceDto['warnings'] = [];
    if (connection) {
      const gaps = gapsIn(await this.overage.gapsOf([accountId]), connection, accountId);
      const blocking = blockingGaps(gaps ?? []);
      // Without an answer nothing is called safe.
      if (!gaps || blocking.length > 0)
        found.set('OVERAGE_CONTROL', { gaps: blocking.join(',') || 'UNKNOWN' });
      warnings = (gaps ?? []).filter((gap) => !blocking.includes(gap));
    }

    const hold = view?.holds[0]?.id ?? null;
    const targets: Record<TargetType, string | null> = {
      AGREEMENT: agreementId,
      ACCOUNT: accountId,
      CONNECTION: providerId,
      POOL: summary.poolIds[0] ?? null,
      QUOTA: view?.tightest?.definitionId ?? null,
      HOLD: hold,
      RATE: accountId,
    };
    const reasons = ORDER.filter((code) => found.has(code)).map((code): Entry => {
      const [remediation, type] = REMEDIES[code];
      const params = found.get(code);
      return {
        code,
        ...(params ? { params } : {}),
        remediation: code === 'ACCOUNT_STATE' ? (BY_STATE[state] ?? remediation) : remediation,
        target: { type, id: targets[type] },
      };
    });
    const inFlight = view?.inFlight ?? null;
    return {
      accountId,
      asOf: now.toISOString(),
      // An account that was activated without a passed check serves: the reason stays visible.
      eligible: reasons.every(({ code }) => code === 'NOT_VERIFIED'),
      reasons,
      warnings,
      inFlight,
      draining: (inFlight ?? 0) > 0 && reasons.some(({ code }) => !STILL_TAKING.includes(code)),
    };
  }

  private async availability(accountId: string): Promise<AvailabilityView | undefined> {
    try {
      return (await this.capacity?.availability([accountId]))?.get(accountId);
    } catch {
      return undefined;
    }
  }
}

function addConnection(
  found: Map<Code, ReasonCode['params']>,
  connection: ConnectionFacts | null,
): void {
  if (!connection || isPending(connection)) return;
  const refusal = callRefusal(connection) ?? serviceRefusal(connection);
  switch (refusal?.code) {
    case 'CONNECTION_NOT_RECORDED':
    case 'PROFILE_UNKNOWN':
    case 'PROFILE_NOT_CONNECTABLE':
      return void found.set('PROFILE_NOT_PERMITTED', undefined);
    case 'ADDRESS_MISSING':
    case 'ADDRESS_NOT_APPROVED':
      return void found.set('ADDRESS_NOT_APPROVED', refusal.params);
    case 'OVERFLOW_NOT_AUTHORIZED':
      return void found.set('OVERFLOW_NOT_AUTHORIZED', undefined);
    default:
  }
}

function addCapacity(
  found: Map<Code, ReasonCode['params']>,
  view: AvailabilityView | undefined,
): void {
  if (!view?.refusal) return;
  const { reason, resetsAt } = view.refusal;
  if (reason === 'no_quota_defined') found.set('NO_QUOTA_DEFINED', undefined);
  if (reason === 'quota_stale') found.set('QUOTA_STALE', undefined);
  // The gaps by name replace it, where the engine names them.
  if (reason === 'overage_uncontrolled') found.set('OVERAGE_CONTROL', { gaps: 'UNKNOWN' });
  if (reason === 'concurrency') found.set('CONCURRENCY_FULL', undefined);
  if (reason === 'capacity') found.set('QUOTA_USED_UP', resetsAt ? { resetsAt } : undefined);
}
