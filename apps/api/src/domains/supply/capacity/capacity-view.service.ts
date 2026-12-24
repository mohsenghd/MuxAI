import { Inject, Injectable } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type { AvailabilityView, CapacityScopes, Clock, ScopeLimitsInForce } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { refusal, uncontrolled } from './admission.ts';
import type { Tx } from './database.ts';
import { holdView, openHolds } from './enforcement-holds.service.ts';
import { fullness } from './exhaustion.ts';
import { gapsOf, mayOverflow, underGate } from './overage-gate.ts';
import { OverageService, sellerSide } from './overage.service.ts';
import { readCaps, roomOf, tightestCap, withOverflow } from './overflow.ts';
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
    private readonly overage: OverageService,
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

  /** For the console; no request asks for it. */
  async syncSources(
    views: AccountQuotaView[],
  ): Promise<Map<string, 'SUPPLIER_REPORTED' | 'MANUALLY_CONFIRMED'>> {
    const synced = views.flatMap(({ windows }) => windows.filter((w) => w.lastSyncAt !== null));
    const ids = [...new Set(synced.map(({ definitionId }) => definitionId))];
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.client.supplyQuotaSnapshot.findMany({
      where: { definitionId: { in: ids }, outcome: { in: ['ADOPTED', 'KEPT_HIGHER'] } },
      distinct: ['definitionId'],
      orderBy: [{ definitionId: 'asc' }, { receivedAt: 'desc' }, { id: 'desc' }],
      select: { definitionId: true, usageSource: true },
    });
    return new Map(
      rows.map(({ definitionId, usageSource }) => [
        definitionId!,
        usageSource === 'MANUALLY_CONFIRMED' ? usageSource : 'SUPPLIER_REPORTED',
      ]),
    );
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
    const { overage: facts } = scopes;
    const models = modelId === undefined ? facts?.modelIds : [modelId];
    const gaps = await this.overage.unbounded(client, scopes, facts, definitions, models, now);
    const unbounded = gaps.length > 0;
    // What a request may cost is not known here, only whether the caps have anything left.
    const beyond =
      !unbounded &&
      mayOverflow(facts) &&
      roomOf(tightestCap(await readCaps(client, scopes, facts!.overflowCap!), now), now) > 0n;
    // The smallest possible request.
    const demands = decisive(states, modelId).map((state) => ({ state, amount: 1n }));
    let refused = refusal({
      scopes,
      contractual: true,
      holds,
      scopeStates,
      demands: beyond ? demands.map(withOverflow) : demands,
      now,
    });
    if (!refused && unbounded) refused = uncontrolled();
    if (!refused && facts && underGate(facts)) {
      const side = await sellerSide(client, accountId, await this.overage.balanceOf(accountId));
      if (gapsOf(facts, models!, definitions, side, now).length > 0) refused = uncontrolled();
    }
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
