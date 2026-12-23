// Active workspaces and users over time. Recording happens off the request path, at most once per
// subject, half hour and process; a failure costs a figure, never a request.
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { CLOCK, type ActivityQuery, type Clock, type PlatformActivityDto } from '@muxai/contracts';
import { NO_WORKSPACE_ID } from '../../../common/auth/decorators.ts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

const DAY_MS = 24 * 3_600_000;
export const SLOT_MS = 30 * 60_000;
/** Pause after a failed write, so an outage does not add a failing statement to every request. */
const RETRY_MS = 60_000;

@Injectable()
export class ActivityService implements OnModuleDestroy {
  private readonly logger = new Logger('Activity');
  private readonly pending = new Set<Promise<void>>();
  private slot = 0;
  private seen = new Set<string>();
  private pausedUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Call for every request whose principal was accepted. */
  record({ workspaceId, userId }: { workspaceId: string; userId: string | null }): void {
    const now = this.clock.now().getTime();
    if (now < this.pausedUntil) return;
    const slot = now - (now % SLOT_MS);
    if (slot !== this.slot) {
      this.slot = slot;
      this.seen = new Set();
    }
    const { seen } = this;
    const rows = [
      { subject: 'WORKSPACE' as const, subjectId: workspaceId === NO_WORKSPACE_ID ? null : workspaceId },
      { subject: 'USER' as const, subjectId: userId },
    ].flatMap(({ subject, subjectId }) =>
      subjectId === null || seen.has(`${subject}:${subjectId}`) ? [] : [{ slot: new Date(slot), subject, subjectId }],
    );
    if (rows.length === 0) return;
    for (const row of rows) seen.add(`${row.subject}:${row.subjectId}`);
    const write: Promise<void> = this.prisma.client.activitySlot
      .createMany({ data: rows, skipDuplicates: true })
      .then(
        () => undefined,
        (error: unknown) => {
          for (const row of rows) seen.delete(`${row.subject}:${row.subjectId}`);
          this.pausedUntil = now + RETRY_MS;
          this.logger.warn(`activity was not recorded: ${describeError(error)}`);
        },
      )
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  /** Operator only. */
  async platformActivity(query: ActivityQuery): Promise<PlatformActivityDto> {
    const to = query.to ? new Date(query.to) : this.clock.now();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 30 * DAY_MS);
    // A slot counts when it overlaps [from, to).
    const slot = { gt: new Date(from.getTime() - SLOT_MS), lt: to };
    const active = async (subject: 'WORKSPACE' | 'USER') => {
      const rows = await this.prisma.client.$queryRaw<{ count: number }[]>`
        SELECT count(DISTINCT subject_id)::int AS count FROM activity_slots
        WHERE slot > ${slot.gt} AND slot < ${slot.lt} AND subject = ${subject}::"ActivitySubject"`;
      return rows[0]?.count ?? 0;
    };
    const [activeWorkspaces, activeUsers, first] = await Promise.all([
      active('WORKSPACE'),
      active('USER'),
      this.prisma.client.activitySlot.findFirst({ orderBy: { slot: 'asc' }, select: { slot: true } }),
    ]);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      activeWorkspaces,
      activeUsers,
      recordedSince: first?.slot.toISOString() ?? null,
    };
  }

  /** Wait for writes in flight (shutdown, tests). */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }
}
