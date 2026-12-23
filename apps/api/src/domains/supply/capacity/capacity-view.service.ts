import { Inject, Injectable } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type { AvailabilityView, CapacityScopes, Clock, ScopeLimitsInForce } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { refusal } from './admission.ts';
import type { Tx } from './database.ts';
import { holdView, openHolds } from './enforcement-holds.service.ts';
import { fullness } from './exhaustion.ts';
import { readLimitsInForce } from './limits-in-force.ts';
import {
  appliesTo,
  loadStates,
  viewOf,
  weakestConfidence,
  type QuotaState,
  type QuotaWindowDetail,
} from './quota-state.ts';
import { lockCounters, readScopeStates } from './scope-state.ts';

export interface AccountQuotaView extends AvailabilityView {
  windows: QuotaWindowDetail[];
}

@Injectable()
export class CapacityViewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Unknown accounts are missing from the answer. */
  async availability(
    accountIds: readonly string[],
    options: { modelId?: string; at?: Date } = {},
  ): Promise<Map<string, AccountQuotaView>> {
    const views = await Promise.all(
      [...new Set(accountIds)].map((accountId) => this.viewAccount(accountId, options)),
    );
    return new Map(views.flatMap((view) => (view ? [[view.accountId, view] as const] : [])));
  }

  private async viewAccount(
    accountId: string,
    { modelId, at }: { modelId?: string; at?: Date },
  ): Promise<AccountQuotaView | null> {
    const scopes = await this.scopes.of(accountId);
    if (!scopes) return null;
    const now = at ?? this.clock.now();
    const { client } = this.prisma;
    const definitions = await client.supplyQuotaDefinition.findMany({
      where: appliesTo(scopes, modelId),
      orderBy: { id: 'asc' },
    });
    const states = await loadStates(client, definitions, now);
    const holds = await openHolds(client, scopes);
    const scopeStates = await readScopeStates(client, scopes);
    const refused = refusal({
      scopes,
      contractual: true,
      holds,
      scopeStates,
      // The smallest possible request.
      demands: decisive(states, modelId).map((state) => ({ state, amount: 1n })),
      now,
    });
    const tightest = states.reduce<(typeof states)[number] | null>(
      (a, b) => (a && fullness(a) >= fullness(b) ? a : b),
      null,
    );
    return {
      accountId,
      admits: refused === null,
      refusal: refused && { ...refused, resetsAt: refused.resetsAt?.toISOString() ?? null },
      inFlight: scopeStates.find(({ scope }) => scope === 'ACCOUNT')?.inFlight ?? 0,
      maxConcurrency: scopes.accountMaxConcurrency,
      windows: states.map((state) => viewOf(state, now)),
      tightest: tightest && {
        definitionId: tightest.definition.id,
        remaining: tightest.available,
        utilizationBps: Number(fullness(tightest)), // not money
      },
      confidence: states.length === 0 ? 'LOW' : weakestConfidence(states.map((s) => s.confidence)),
      holds: holds.map(holdView),
    };
  }

  /** Nothing can be reserved on the account or its groups from here until the transaction ends. */
  async limitsInForce(
    scopes: Pick<CapacityScopes, 'accountId' | 'agreementId' | 'quotaGroupIds'>,
    tx: Tx,
  ): Promise<ScopeLimitsInForce[]> {
    await lockCounters(tx, scopes);
    // Read the time only now: waiting for the locks may have taken a while.
    return readLimitsInForce(tx, scopes, this.clock.now());
  }

  heldCount(accountId: string, tx: Tx = this.prisma.client): Promise<number> {
    return tx.supplyCapacityReservation.count({
      where: { accountId, state: 'HELD' },
    });
  }
}

/** Without a model, a limit on some models does not stop requests for the others. */
function decisive(states: QuotaState[], modelId: string | undefined): QuotaState[] {
  if (modelId !== undefined) return states;
  const general = states.filter(({ definition }) => definition.modelIds.length === 0);
  if (general.length > 0) return general;
  return states
    .slice(0, 1)
    .map((first) => states.reduce((a, b) => (fullness(b) < fullness(a) ? b : a), first));
}
