// A renewal at another price changes the planning rate (S06 §4): the derived rates of the account are
// published again from the cost of the new term, in the transaction that records it. Old attempts
// keep the version they were served with.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AUDIT_PORT,
  CLOCK,
  EVENT_BUS,
  SUPPLY_NO_RATE_MODEL_ID,
  type AuditPort,
  type Clock,
  type DomainEvent,
  type EventBus,
  type NanoUsd,
  type QuotaUnit,
  type UnitPrices,
} from '@muxai/contracts';
import { planningUnitCosts } from '@muxai/billing';
import type { Prisma, SupplyCostRate } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Tx } from './database.ts';
import { ExpenseBook, lockForEntry } from './expense-book.ts';
import { MarginBreachesService } from './margin-breaches.service.ts';
import { isBundle } from './supply-directory.ts';
import {
  feeColumns,
  feesOf,
  MAX_UNIT_COST,
  overflowColumns,
  overflowCostsOf,
} from './unit-costs.ts';

/** How long an announcement asks for the end of a transaction; no caller takes this long. */
const GIVE_UP_MS = 15 * 60_000;
const LONGEST_PAUSE_MS = 2_000;
const SHUTDOWN_WAIT_MS = 5_000;

type Outcome = Extract<DomainEvent, { type: 'supply.rates_after_term' }>['outcome'];

export interface NewTerm {
  accountId: string;
  termId: string;
  start: Date;
  end: Date;
  /** Of the term, from its expense rows. */
  landedCost: NanoUsd;
  recordedByUserId: string;
  /** The same request was recorded before. */
  repeated: boolean;
}

interface PricedTerm extends Pick<
  NewTerm,
  'accountId' | 'termId' | 'start' | 'landedCost' | 'recordedByUserId'
> {
  /** First moment of its rate. */
  from: Date;
  now: Date;
  /** The term just recorded or priced, when this one was recorded earlier and begins later. */
  successorOf?: string;
}

interface PublishedTerm {
  accountId: string;
  termId: string;
  /** First moment of its rate. */
  from: Date;
  now: Date;
  recordedByUserId: string;
}

interface Change {
  termId: string;
  version: { id: string; replaced: string } | null;
  outcomes: Outcome[];
}

@Injectable()
export class TermRatesService implements OnModuleDestroy {
  private readonly logger = new Logger('TermRates');
  private readonly announcing = new Set<Promise<void>>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    // The margin watch needs the inventory, and the inventory needs this service.
    private readonly moduleRef: ModuleRef,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  /** An open transaction of another process must not keep this one from stopping. */
  async onModuleDestroy(): Promise<void> {
    await this.announcedWithin(SHUTDOWN_WAIT_MS);
    this.stopping.abort();
    await this.announcedWithin(1_000); // time to say what was not announced
  }

  private async announcedWithin(ms: number): Promise<void> {
    const limit = new AbortController();
    await Promise.race([
      this.announced(),
      sleep(ms, undefined, { signal: limit.signal }).catch(() => undefined),
    ]);
    limit.abort();
  }

  /** Every announcement under way is made. */
  async announced(): Promise<void> {
    await Promise.all(this.announcing);
  }

  /**
   * Call it once the expenses of the term are written, with the handle of that transaction.
   */
  async follow(tx: Tx, term: NewTerm): Promise<void> {
    const { accountId, termId, start, end, recordedByUserId } = term;
    if (term.repeated) return;
    await lockForEntry(tx, [accountId]);
    // After the wait: what was published meanwhile is older.
    const now = this.clock.now();
    // A term recorded after it began prices nothing that was served before that.
    const from = start > now ? start : now;
    if (end <= from) return;
    const own = await this.publish(tx, { ...term, from, now });
    await this.followLater(
      tx,
      { accountId, termId, from, now, recordedByUserId },
      own ? [own] : [],
    );
  }

  /**
   * A rate version belongs to a term and ends when the next one begins. A new version, or a term
   * recorded into a gap, changes what the later terms follow, and those that cost the same as the
   * one before them have no version yet. Call it with the lock of the book, after the version of
   * the term `before` is written; `changes` are announced with those of the later terms.
   */
  async followLater(tx: Tx, before: PublishedTerm, changes: Change[] = []): Promise<void> {
    const { accountId, termId, from, now, recordedByUserId } = before;
    const later = await tx.supplyTerm.findMany({
      where: { accountId, id: { not: termId }, startsAt: { gt: from } },
      orderBy: { startsAt: 'asc' },
      select: { id: true, startsAt: true },
    });
    const costs = await this.book.landedCosts(
      tx,
      later.map(({ id }) => id),
    );
    for (const { id, startsAt } of later) {
      const change = await this.publish(tx, {
        accountId,
        termId: id,
        start: startsAt,
        from: startsAt,
        now,
        landedCost: costs.get(id) ?? 0n,
        recordedByUserId,
        successorOf: termId,
      });
      if (change) changes.push(change);
    }
    if (changes.length === 0) return;
    const [current] = await tx.$queryRaw<{ xid: string }[]>`
      SELECT pg_current_xact_id()::text AS xid`;
    this.announceAfterCommit(accountId, current!.xid, changes, now);
  }

  /** The version of a term that costs something else than the rate in force when it begins. */
  private async publish(tx: Tx, term: PricedTerm): Promise<Change | null> {
    const { accountId, termId, landedCost, from: validFrom, now } = term;
    // Its own version, also one of the operator, decides from its start.
    const own = { termId, validFrom: { lte: validFrom } };
    if (await tx.supplyCostRate.findFirst({ where: own, select: { id: true } })) return null;
    const newest = (where: Prisma.SupplyCostRateWhereInput) =>
      tx.supplyCostRate.findFirst({
        where: { accountId, validFrom: { lte: validFrom }, ...where },
        orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
      });
    const replaced = await newest({});
    if (!replaced) return null;
    const withoutRate = await tx.supplyCostRate.findMany({
      where: { accountId, modelId: SUPPLY_NO_RATE_MODEL_ID },
      select: { versionId: true },
    });
    const incomplete = withoutRate.map((row) => row.versionId);
    const hadNoRate = incomplete.includes(replaced.versionId);
    // After a term without a rate, the rates come back as they were before it.
    const pattern = await newest({ versionId: { notIn: incomplete } });
    const card = pattern
      ? await tx.supplyCostRate.findMany({
          where: { versionId: pattern.versionId },
          orderBy: { sequence: 'asc' },
        })
      : [];
    const stated = card.filter((row) => row.overridden);
    const derived = card.filter((row) => !row.overridden);
    if (hadNoRate) {
      if (landedCost <= 0n) return null; // free again
    } else {
      // A card with stated rates only stays as it is, so it does not follow the cost of the terms.
      const previous =
        derived.length === 0
          ? await tx.supplyTerm.findFirst({
              where: { accountId, id: { not: termId }, startsAt: { lt: term.start } },
              orderBy: { startsAt: 'desc' },
              select: { id: true },
            })
          : null;
      const before = previous
        ? (await this.book.landedCosts(tx, [previous.id])).get(previous.id)
        : replaced.landedCost;
      // Nobody states the size of a bundle with its purchase: at the same price it may hold less.
      // So its card is published again, or announced as kept, and an operator looks at it.
      if (before === landedCost && !(await isBundle(tx, accountId))) return null;
    }
    // Nothing to publish for a later term; its operators were told when it was recorded.
    if (term.successorOf && derived.length === 0) return null;

    const outcomes: Outcome[] = [];
    let version: Change['version'] = null;
    if (derived.length > 0) {
      const versionId = randomUUID();
      const common = {
        versionId,
        accountId,
        termId,
        // The column takes no zero: the version of a free term keeps the last known cost.
        landedCost: landedCost > 0n ? landedCost : replaced.landedCost,
        validFrom,
        createdAt: now,
      };
      const published = derived.flatMap((row) => {
        const costs = derive(row, landedCost);
        return costs ? [{ ...inputsOf(row), ...common, ...costs }] : [];
      });
      const none = {
        ...inputsOf(derived[0]!),
        ...common,
        ...NOTHING,
        modelId: SUPPLY_NO_RATE_MODEL_ID,
        note: 'No rate follows from the cost of this term. State or publish one.',
      };
      await tx.supplyCostRate.createMany({
        data: [
          ...(published.length > 0 ? published : [none]),
          ...stated.map(({ id: _id, sequence: _sequence, ...row }) => ({ ...row, ...common })),
        ].map((row) => ({ ...row, createdByUserId: term.recordedByUserId })),
      });
      await this.note(tx, 'supply.cost_rate_created', term, {
        versionId,
        replacedVersionId: replaced.versionId,
        cause: term.successorOf ? 'term_before_it_changed' : 'term_recorded',
        ...(term.successorOf ? { changedTermId: term.successorOf } : {}),
        validFrom: validFrom.toISOString(),
      });
      version = { id: versionId, replaced: replaced.versionId };
      outcomes.push(published.length > 0 ? 'REPUBLISHED' : 'NO_RATE');
    }
    if (stated.length > 0) {
      await this.note(tx, 'supply.stated_rate_kept', term, {
        costRateIds: stated.map((row) => row.id),
        previousLandedCost: replaced.landedCost.toString(),
      });
      outcomes.push('STATED_KEPT');
    }
    return outcomes.length > 0 ? { termId, version, outcomes } : null;
  }

  private note(tx: Tx, action: string, term: PricedTerm, metadata: Record<string, unknown>) {
    const { accountId, termId, landedCost, recordedByUserId } = term;
    return this.audit.record(
      {
        principal: null,
        workspaceId: null,
        action,
        targetType: 'supply_account',
        targetId: accountId,
        metadata: { termId, landedCost: landedCost.toString(), recordedByUserId, ...metadata },
      },
      { transaction: tx },
    );
  }

  /**
   * The caller commits, and nobody tells this service when. It asks how that transaction ended, in
   * short queries that hold no connection and no lock between them. Nothing waits for this, least of
   * all the caller. A process that dies in between announces nothing: the breach is still in the
   * list, and the outcome in the audit log.
   */
  private announceAfterCommit(
    accountId: string,
    xid: string,
    changes: readonly Change[],
    at: Date,
  ): void {
    const work = this.committed(xid)
      .then(async (committed) => {
        if (!committed) return;
        for (const { termId, outcomes } of changes)
          for (const outcome of outcomes)
            this.events.publish({
              type: 'supply.rates_after_term',
              accountId,
              termId,
              outcome,
              occurredAt: at.toISOString(),
            });
        const breaches = this.moduleRef.get(MarginBreachesService, { strict: false });
        for (const { version } of changes)
          if (version) await breaches.announce(accountId, version.id, version.replaced);
      })
      .catch((error: unknown) => {
        const what = changes
          .map(({ termId, version }) => `term=${termId} version=${version?.id ?? 'none'}`)
          .join(' ');
        this.logger.error(`account=${accountId} ${what} not announced: ${describeError(error)}`);
      })
      .finally(() => this.announcing.delete(work));
    this.announcing.add(work);
  }

  /** How the transaction ended. Throws when that is not known in time. */
  private async committed(xid: string): Promise<boolean> {
    const deadline = performance.now() + GIVE_UP_MS;
    const { signal } = this.stopping;
    let problem = 'its transaction is still open';
    for (let wait = 20; ; wait = wait * 2 < LONGEST_PAUSE_MS ? wait * 2 : LONGEST_PAUSE_MS) {
      try {
        const [row] = await this.prisma.client.$queryRaw<{ status: string | null }[]>`
          SELECT pg_xact_status(${xid}::text::xid8) AS status`;
        if (row?.status === 'committed') return true;
        if (row?.status === 'aborted') return false;
      } catch (error) {
        problem = describeError(error); // no connection now, perhaps the next time
      }
      if (signal.aborted) throw new Error(`the process stops, ${problem}`);
      if (performance.now() > deadline) throw new Error(problem);
      await sleep(wait, undefined, { signal }).catch(() => undefined);
    }
  }
}

const NOTHING = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

/** What a derivation starts from; the fees and the metered rate are the supplier's own and stay. */
const inputsOf = (row: SupplyCostRate) => ({
  modelId: row.modelId,
  ...feeColumns(feesOf(row)),
  ...overflowColumns(overflowCostsOf(row)),
  overridden: false,
  allowance: row.allowance,
  allowanceUnit: row.allowanceUnit,
  targetUtilizationBps: row.targetUtilizationBps,
  note: row.note,
});

/** As for a rate an operator publishes. `null` = none: a cost of zero would look free. */
function derive(row: SupplyCostRate, landedCost: NanoUsd): UnitPrices | null {
  if (landedCost <= 0n) return null;
  const { allowance, targetUtilizationBps } = row;
  const costs = planningUnitCosts(
    { landedCost, allowance, targetUtilizationBps },
    row.allowanceUnit as QuotaUnit,
  );
  return costs && Object.values(costs).every((cost) => cost <= MAX_UNIT_COST) ? costs : null;
}
