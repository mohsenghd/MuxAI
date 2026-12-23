// Removes what the gateway keeps for a limited time only.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { CLOCK, JOB_REGISTRY } from '@muxai/contracts';
import type { Clock, JobRegistry } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';

export const RETENTION_JOB = 'gateway.retention';
const EVERY_SECONDS = 3_600;
/** To become configurable: the variable has to be added to `@muxai/config` first. */
export const DECISION_RETENTION_DAYS = 90;
const BATCH = 5_000;

@Injectable()
export class RetentionJob implements OnModuleInit {
  private readonly logger = new Logger('GatewayRetention');

  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(RETENTION_JOB, () => this.run());
    this.jobs.schedule(RETENTION_JOB, EVERY_SECONDS);
  }

  async run(decisionDays = DECISION_RETENTION_DAYS): Promise<void> {
    const now = this.clock.now();
    const { client } = this.prisma;
    const { count: keys } = await client.gatewayIdempotencyKey.deleteMany({
      where: { expiresAt: { lte: now } },
    });
    const before = new Date(now.getTime() - decisionDays * 86_400_000);
    let decisions = 0;
    for (;;) {
      // An incident that is not resolved yet may still need the decision of its request.
      const removed = await client.$executeRaw`
        DELETE FROM supply_routing_decisions WHERE id IN (
          SELECT d.id FROM supply_routing_decisions d
           WHERE d.created_at < ${before}
             AND NOT EXISTS (SELECT 1 FROM supply_incidents i
                              WHERE i.request_id = d.request_id AND i.status <> 'RESOLVED')
           LIMIT ${BATCH})`;
      decisions += removed;
      if (removed < BATCH) break;
    }
    if (keys + decisions > 0)
      this.logger.log(`removed ${keys} idempotency keys and ${decisions} routing decisions`);
  }
}
