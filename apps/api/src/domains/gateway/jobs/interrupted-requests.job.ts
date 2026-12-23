// Requests left open by a process that died. No usage is invented and no money is moved: the
// customer's hold is parked and reviewed in billing, the supplier's capacity in the capacity engine.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { CLOCK, JOB_REGISTRY } from '@muxai/contracts';
import type { Clock, JobRegistry } from '@muxai/contracts';
import { DEFAULT_RETRY_POLICY } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { RequestLogService } from '../request-log.service.ts';

export const INTERRUPTED_REQUESTS_JOB = 'gateway.close-interrupted';
const EVERY_SECONDS = 60;
/** For waits between the attempts, a slow settlement and clocks that differ. */
const MARGIN_MS = 10 * 60_000;

@Injectable()
export class InterruptedRequestsJob implements OnModuleInit {
  private readonly logger = new Logger('InterruptedRequests');

  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly prisma: PrismaService,
    private readonly requests: RequestLogService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register(INTERRUPTED_REQUESTS_JOB, () => this.run());
    this.jobs.schedule(INTERRUPTED_REQUESTS_JOB, EVERY_SECONDS);
  }

  /** The deadline is longer than any living request can take. */
  async run(): Promise<void> {
    const { _max } = await this.prisma.client.providerRoute.aggregate({
      _max: { totalTimeoutMs: true },
    });
    const longest = DEFAULT_RETRY_POLICY.maxAttempts * (_max.totalTimeoutMs ?? 0) + MARGIN_MS;
    const closed = await this.requests.closeInterrupted(
      new Date(this.clock.now().getTime() - longest),
    );
    for (const { id, status } of closed)
      this.logger.warn(`request=${id} was left open by a stopped process, closed as ${status}`);
  }
}
