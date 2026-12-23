// Free connection checks of the accounts in use. Suppliers without a free check are not probed:
// their health comes from traffic alone. A check can take an account out of use, and it can undo
// only what a check did: it never lifts a hold and never touches a suspended account.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, ROUTABLE_ACCOUNT_STATES, SUPPLY_CONNECTION_PORT } from '@muxai/contracts';
import type {
  Clock,
  SupplyAccountState,
  SupplyAccountSummary,
  SupplyConnectionPort,
  SupplyFailureClass,
} from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { SupplyEnforcementService } from '../../gateway/supply/supply-enforcement.service.ts';
import { SupplyIncidentsService } from '../../gateway/supply/supply-incidents.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';
import { NOT_CHECKED } from './supply-connection.service.ts';

/** In a row; fewer can be a blip. */
export const FAILURES_UNTIL_DEGRADED = 3;
const PARALLEL = 10;
/** The supplier answered, so the connection is fine; the quota engine deals with the rest. */
const ANSWERS_OF_A_HEALTHY_SUPPLIER: readonly SupplyFailureClass[] = [
  'QUOTA_EXHAUSTED',
  'CAPACITY_UNAVAILABLE',
];
const PASSING: readonly SupplyFailureClass[] = ['TEMPORARY_UPSTREAM', 'NETWORK_TIMEOUT'];

@Injectable()
export class HealthProbeService {
  private readonly logger = new Logger('SupplyHealthProbe');

  constructor(
    private readonly prisma: PrismaService,
    private readonly ports: SupplyPorts,
    private readonly enforcement: SupplyEnforcementService,
    private readonly incidents: SupplyIncidentsService,
    @Inject(SUPPLY_CONNECTION_PORT) private readonly connection: SupplyConnectionPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async run(): Promise<void> {
    const accounts = ((await this.ports.directory?.accountSummaries()) ?? []).filter(
      ({ archivedAt, state }) =>
        archivedAt === null && (ROUTABLE_ACCOUNT_STATES as readonly string[]).includes(state),
    );
    const queue = [...accounts];
    const worker = async (): Promise<void> => {
      for (let account = queue.shift(); account; account = queue.shift()) {
        try {
          await this.check(account);
        } catch (error) {
          this.logger.error(`account=${account.id} not checked: ${describeError(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  }

  private async check(account: SupplyAccountSummary): Promise<void> {
    const startedAt = performance.now();
    const result = await this.connection.validate(account.id);
    if (!result.ok && NOT_CHECKED.includes(result.detail)) return;
    const failureClass = result.ok ? null : (result.failureClass ?? 'TEMPORARY_UPSTREAM');
    const ok = failureClass === null || ANSWERS_OF_A_HEALTHY_SUPPLIER.includes(failureClass);
    const { client } = this.prisma;
    const before = await client.supplySourceCheck.findUnique({ where: { accountId: account.id } });
    const failures = ok ? 0 : (before?.failures ?? 0) + 1;
    const now = this.clock.now();

    let degraded = before?.degraded ?? false;
    if (ok && degraded) {
      await this.move(account.id, 'ACTIVE', ['DEGRADED'], 'health_check_passed');
      degraded = false;
    }
    if (failureClass && PASSING.includes(failureClass) && failures >= FAILURES_UNTIL_DEGRADED) {
      await this.incidents.open({
        accountId: account.id,
        agreementId: account.agreementId,
        providerId: account.providerId,
        failureClass,
        code: 'health_check_failed',
        detail: result.detail ?? 'the connection check failed',
      });
      const from = ['ACTIVE', 'LIMITED', 'EXPIRING'] as const;
      // Also when it was degraded before: an operator's ACTIVE does not end an outage.
      degraded = (await this.move(account.id, 'DEGRADED', from, 'health_check_failed')) || degraded;
    }
    const data = {
      checkedAt: now,
      ok,
      latencyMs: Math.round(performance.now() - startedAt),
      failureClass,
      detail: result.detail?.slice(0, 500) ?? null,
      failures,
      degraded,
      ...(ok ? { lastSuccessAt: now } : {}),
    };
    await client.supplySourceCheck.upsert({
      where: { accountId: account.id },
      create: { accountId: account.id, ...data },
      update: data,
    });
    if (!ok && failureClass) {
      // Passing failures demand nothing; a refused key or a restriction does, as it does for a request.
      await this.enforcement.enforce(
        { ...account, accountId: account.id, modelId: null },
        failureClass,
        result.detail ?? 'the connection check failed',
      );
    }
  }

  private async move(
    accountId: string,
    to: SupplyAccountState,
    expectedFrom: readonly SupplyAccountState[],
    reason: string,
  ): Promise<boolean> {
    const result = await this.ports.directory?.transition(
      accountId,
      to,
      { kind: 'health', actorUserId: null, reason },
      { expectedFrom },
    );
    return result?.changed ?? false;
  }
}
