// Shows a supplier-reported exhaustion as the account state QUOTA_EXHAUSTED, and takes it back. The
// stored exhaustion is what stops requests; the state only follows it, so nothing here may fail
// the caller, and whatever a crash or an error left behind is put right by the next sweep.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, EVENT_BUS } from '@muxai/contracts';
import type { Clock, EventBus, SupplyAccountState, SupplyAccountSummary } from '@muxai/contracts';
import type { SupplyQuotaDefinition } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import type { Exhaustion } from './exhaustion.ts';
import { inScopes, scopeKeys } from './scope-state.ts';

/**
 * Suspended, expired and disabled accounts keep the state that somebody or something gave them.
 * EXPIRING returns with the next expiry run. DEGRADED would not return: the health probe sets it
 * once per outage, and a pool that excludes degraded accounts would then use a failing one.
 */
const IN_SERVICE = [
  'ACTIVE',
  'LIMITED',
  'EXPIRING',
] as const satisfies readonly SupplyAccountState[];
const SHOWN = 'QUOTA_EXHAUSTED' satisfies SupplyAccountState;

const REASON = { [SHOWN]: 'supplier_quota_exhausted', ACTIVE: 'quota_available_again' } as const;

@Injectable()
export class AccountStateService {
  private readonly logger = new Logger('SupplyCapacity');

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** After the commit that stored the exhaustion. */
  async announce(accountId: string, exhaustion: Exhaustion): Promise<void> {
    const { scope, definitionId, until, isNew } = exhaustion;
    if (isNew && definitionId !== null) {
      this.events.publish({
        type: 'supply.quota_exhausted',
        accountId,
        definitionId,
        scope: scope.scope,
        resetsAt: until.toISOString(),
        occurredAt: this.clock.now().toISOString(),
      });
    }
    // A shared limit stops every member, not only the account that ran into it.
    await this.refresh(scope.scope === 'ACCOUNT' ? [accountId] : undefined);
  }

  /** Brings the accounts (all when omitted) in line with what is exhausted now. Never rejects. */
  async refresh(accountIds?: string[]): Promise<{ failed: number }> {
    let failed = 0;
    try {
      const accounts = await this.scopes.directory().accountSummaries(accountIds);
      const exhausted = await this.exhaustedScopes();
      for (const account of accounts) {
        try {
          await this.align(account, exhausted);
        } catch (error) {
          failed += 1;
          this.logger.error(`account=${account.id} state not updated: ${describeError(error)}`);
        }
      }
    } catch (error) {
      failed += 1;
      this.logger.error(`account states not updated: ${describeError(error)}`);
    }
    return { failed };
  }

  private async align(account: SupplyAccountSummary, exhausted: Set<string>): Promise<void> {
    if (account.archivedAt !== null) return;
    const { id: accountId, state } = account;
    const scopes = { ...account, accountId };
    const stopped = scopeKeys(scopes).some(({ scope, scopeId }) =>
      exhausted.has(`${scope}:${scopeId}`),
    );
    let to: 'QUOTA_EXHAUSTED' | 'ACTIVE';
    let expectedFrom: readonly SupplyAccountState[];
    if (stopped && (IN_SERVICE as readonly string[]).includes(state)) {
      to = SHOWN;
      expectedFrom = IN_SERVICE;
    } else if (!stopped && state === SHOWN && account.currentTermId !== null) {
      const held = await this.prisma.client.supplyEnforcementHold.count({
        where: { liftedAt: null, ...inScopes(scopes) },
      });
      if (held > 0) return;
      to = 'ACTIVE';
      expectedFrom = [SHOWN];
    } else {
      return;
    }
    const cause = { kind: 'quota', actorUserId: null, reason: REASON[to] } as const;
    await this.scopes.directory().transition(accountId, to, cause, { expectedFrom });
  }

  /** Scopes in which no request at all is possible until a reset. */
  private async exhaustedScopes(): Promise<Set<string>> {
    const { client } = this.prisma;
    const until = { gt: this.clock.now() };
    const [windows, states] = await Promise.all([
      client.supplyQuotaWindow.findMany({
        where: { current: true, exhaustedUntil: until, definition: { archivedAt: null } },
        select: { definition: true },
      }),
      client.supplyCapacityScopeState.findMany({ where: { exhaustedUntil: until } }),
    ]);
    return new Set(
      [...windows.map(({ definition }) => definition).filter(limitsEveryRequest), ...states].map(
        ({ scope, scopeId }) => `${scope}:${scopeId}`,
      ),
    );
  }
}

/** An account whose image quota, or whose quota for one model, is used up still serves the rest. */
function limitsEveryRequest({ modelIds, unit, coefficients }: SupplyQuotaDefinition): boolean {
  if (modelIds.length > 0) return false;
  switch (unit) {
    case 'REQUESTS':
    case 'TOKENS_TOTAL':
    case 'TOKENS_INPUT':
    case 'TOKENS_OUTPUT':
      return true;
    case 'IMAGES':
    case 'AUDIO_MS':
    case 'VIDEO_MS':
      return false;
    case 'INFERENCE_UNITS':
    case 'CREDITS':
    case 'CUSTOM': {
      const { requests = '0', inputTokens = '0' } = coefficients as Record<string, string>;
      return BigInt(requests) > 0n || BigInt(inputTokens) > 0n;
    }
  }
}
