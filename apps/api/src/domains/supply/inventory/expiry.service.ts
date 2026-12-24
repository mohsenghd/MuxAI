// Term expiry: warnings, the EXPIRING and EXPIRED states, and the operator's warning days. The
// system only announces: it never buys or renews anything.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_EXPIRY_WARNING_DAYS,
  EVENT_BUS,
  type Principal,
  type SetInventorySettings,
  type SupplyAccountState,
  type SupplyInventorySettingsDto,
} from '@muxai/contracts';
import { InProcessEventBus } from '../../../common/events/in-process-event-bus.ts';
import { describeError } from '../../../common/logging/redact.ts';
import { bundleProviders } from './connection-facts.ts';
import { EXPIRABLE, LifecycleService, lockAccount } from './lifecycle.service.ts';
import { InventoryWork, operatorId, type Tx, type Work } from './support.ts';

const DAY = 86_400_000;
export const EXPIRY_NOTICE = 0;
/** How long subscribers may take: for one notice, and for all notices of a run. */
const DELIVERY_LIMITS = { noticeMs: 10_000, runMs: 30_000 };

export interface ExpiryFacts {
  state: SupplyAccountState;
  warningDays: readonly number[];
  /** `false` = a usage bundle: nobody is reminded to renew it, only told when it has ended. */
  renews?: boolean;
  terms: readonly { id: string; startsAt: Date; endsAt: Date; notices: readonly number[] }[];
}
export interface ExpiryPlan {
  to: SupplyAccountState | null;
  /** One message, plus the larger thresholds it makes obsolete. */
  notice: {
    termId: string;
    threshold: number;
    passed: number[];
    daysLeft: number;
  } | null;
}

/** What has to happen now. Pure; repeating it after its result was stored gives nothing to do. */
export function planExpiry(
  { state, warningDays, terms, renews = true }: ExpiryFacts,
  now: Date,
): ExpiryPlan {
  const none: ExpiryPlan = { to: null, notice: null };
  const ordered = [...terms].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const last = ordered.at(-1);
  if (!last || state === 'ARCHIVED') return none;
  if (last.endsAt <= now)
    return {
      to: (EXPIRABLE as readonly SupplyAccountState[]).includes(state) ? 'EXPIRED' : null,
      notice: last.notices.includes(EXPIRY_NOTICE)
        ? null
        : {
            termId: last.id,
            threshold: EXPIRY_NOTICE,
            passed: [],
            daysLeft: 0,
          },
    };

  // The end that matters is the end of uninterrupted cover, not of the term running now.
  let cover = ordered.find((term) => term.startsAt <= now && term.endsAt > now);
  if (!cover) return none; // between two terms, or before the first
  for (const term of ordered)
    if (term.startsAt <= cover.endsAt && term.endsAt > cover.endsAt) cover = term;
  const left = cover.endsAt.getTime() - now.getTime();
  const reached = warningDays.filter((days) => days * DAY >= left).sort((a, b) => a - b);
  const [nearest] = reached;
  if (nearest === undefined) return { to: state === 'EXPIRING' ? 'ACTIVE' : null, notice: null };
  const known = cover.notices;
  return {
    // DEGRADED keeps its state: hiding it would let the account into pools that exclude it.
    to: state === 'ACTIVE' || state === 'LIMITED' ? 'EXPIRING' : null,
    notice:
      !renews || known.includes(nearest)
        ? null
        : {
            termId: cover.id,
            threshold: nearest,
            passed: reached.filter((days) => days !== nearest && !known.includes(days)),
            daysLeft: Math.ceil(left / DAY),
          },
  };
}

@Injectable()
export class ExpiryService {
  private readonly logger = new Logger('SupplyExpiry');
  private readonly limits = { ...DELIVERY_LIMITS };
  private lastDelivery: Promise<void> = Promise.resolve();

  constructor(
    private readonly work: InventoryWork,
    private readonly lifecycle: LifecycleService,
    @Inject(EVENT_BUS) private readonly events: InProcessEventBus,
  ) {}

  /** Job. Reads without locks and opens a transaction only for an account that needs one. */
  async run(): Promise<number> {
    const general = await this.generalDays(this.work.db);
    const accounts = await this.work.db.supplyAccount.findMany({
      where: { archivedAt: null, terms: { some: {} } },
      select: FACTS,
    });
    const bundles = await bundleProviders(this.work.db);
    let changed = 0;
    for (const account of accounts) {
      const plan = planExpiry(factsOf(account, general, bundles), this.work.now());
      if (!plan.to && !plan.notice) continue;
      try {
        await this.work.run(null, (work) => this.applyIn(work, account.id));
        changed += 1;
      } catch (error) {
        // One broken account must not silence the warnings of all others; the next run retries.
        this.logger.error(`expiry of account ${account.id} failed: ${describeError(error)}`);
      }
    }
    // One delivery at a time, so overlapping runs of this process send a notice once.
    const delivery = this.lastDelivery.then(() => this.deliverNotices());
    this.lastDelivery = delivery.catch(() => undefined);
    await delivery;
    return changed;
  }

  /**
   * Sends what applyIn recorded. A notice stays open until every subscriber has handled it, so a
   * crash or a failed handler only delays it to the next run. No transaction is open meanwhile:
   * subscribers need connections of their own. A second worker, or a crash in between, may send a
   * notice twice; subscribers drop the repeat (notification dedupe key).
   *
   * A subscriber that hangs must not keep the next run from changing states: whatever does not fit
   * into the limits waits for that run.
   */
  private async deliverNotices(): Promise<void> {
    const { db } = this.work;
    const waiting = await db.supplyExpiryNotice.findMany({
      where: { announced: true, deliveredAt: null },
      include: { term: { select: { accountId: true, endsAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const deadline = performance.now() + this.limits.runMs;
    for (const [index, { termId, thresholdDays, daysLeft, term }] of waiting.entries()) {
      const left = Math.min(this.limits.noticeMs, deadline - performance.now());
      if (left <= 0) {
        this.logger.warn(`${waiting.length - index} expiry notices wait for the next run`);
        return;
      }
      try {
        const { accountId } = term;
        const endsAt = term.endsAt.toISOString();
        const handled = await within(
          left,
          this.events.deliver(
            thresholdDays === EXPIRY_NOTICE
              ? { type: 'supply.expired', accountId, termId, expiredAt: endsAt }
              : { type: 'supply.expiring', accountId, termId, daysLeft, expiresAt: endsAt },
          ),
        );
        if (handled === 'timeout')
          this.logger.error(`expiry notice of term ${termId} waits: a subscriber takes too long`);
        else if (handled)
          await db.supplyExpiryNotice.updateMany({
            where: { termId, thresholdDays, deliveredAt: null },
            data: { deliveredAt: this.work.now() },
          });
      } catch (error) {
        this.logger.error(`expiry notice of term ${termId} waits: ${describeError(error)}`);
      }
    }
  }

  /** Brings one account up to date inside the caller's transaction. The job sends the notice. */
  async applyIn(work: Work, accountId: string): Promise<void> {
    const { tx } = work;
    await lockAccount(tx, accountId);
    const account = await tx.supplyAccount.findUniqueOrThrow({
      where: { id: accountId },
      select: FACTS,
    });
    const now = this.work.now();
    const general = await this.generalDays(tx);
    const bundles = await bundleProviders(tx, [account.providerId]);
    const { to, notice } = planExpiry(factsOf(account, general, bundles), now);
    if (to)
      await this.lifecycle.apply(work, accountId, to, {
        kind: 'expiry',
        actorUserId: null,
        reason:
          to === 'EXPIRED' ? 'term_ended' : to === 'EXPIRING' ? 'term_ending' : 'term_extended',
      });
    if (!notice) return;
    await tx.supplyExpiryNotice.createMany({
      data: [
        {
          termId: notice.termId,
          thresholdDays: notice.threshold,
          announced: true,
          daysLeft: notice.daysLeft,
          createdAt: now,
        },
        ...notice.passed.map((thresholdDays) => ({
          termId: notice.termId,
          thresholdDays,
          announced: false,
          daysLeft: notice.daysLeft,
          createdAt: now,
        })),
      ],
    });
  }

  async settings(): Promise<SupplyInventorySettingsDto> {
    const row = await this.work.db.supplyInventorySettings.findUnique({ where: { id: 'default' } });
    return {
      warningDays: row?.warningDays ?? [...DEFAULT_EXPIRY_WARNING_DAYS],
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  async setSettings(
    principal: Principal,
    { warningDays }: SetInventorySettings,
  ): Promise<SupplyInventorySettingsDto> {
    const data = { warningDays, updatedByUserId: operatorId(principal) };
    await this.work.run(principal, async ({ tx, note }) => {
      await tx.supplyInventorySettings.upsert({
        where: { id: 'default' },
        create: { id: 'default', ...data },
        update: data,
      });
      await note('supply.settings.updated', 'supply_settings', 'default', { warningDays });
    });
    return this.settings();
  }

  private async generalDays(db: Tx): Promise<number[]> {
    const row = await db.supplyInventorySettings.findUnique({ where: { id: 'default' } });
    return row?.warningDays ?? [...DEFAULT_EXPIRY_WARNING_DAYS];
  }
}

/** `work` goes on after the time is up; only the waiting ends. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const FACTS = {
  id: true,
  providerId: true,
  state: true,
  ownWarningDays: true,
  warningDays: true,
  terms: {
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      expiryNotices: { select: { thresholdDays: true } },
    },
  },
} as const;

function factsOf(
  row: {
    providerId: string;
    state: SupplyAccountState;
    ownWarningDays: boolean;
    warningDays: number[];
    terms: {
      id: string;
      startsAt: Date;
      endsAt: Date;
      expiryNotices: { thresholdDays: number }[];
    }[];
  },
  general: number[],
  bundles: ReadonlySet<string>,
): ExpiryFacts {
  return {
    state: row.state,
    warningDays: row.ownWarningDays ? row.warningDays : general,
    renews: !bundles.has(row.providerId),
    terms: row.terms.map(({ expiryNotices, ...term }) => ({
      ...term,
      notices: expiryNotices.map((entry) => entry.thresholdDays),
    })),
  };
}
