// Supply figures for the operator: totals only, so nothing in them names an account, a customer or a
// request. The checks and views are the domains' own; a part that cannot be read is null.
import { Inject, Injectable, Logger, Optional, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  CLOCK,
  SUPPLY_CAPACITY_PORT,
  type Clock,
  type SupplyCapacityPort,
  type SupplyMetrics,
} from '@muxai/contracts';
import { describeError } from '../../common/logging/redact.ts';
import { PrismaService } from '../../common/prisma.service.ts';
import { ReconciliationService } from '../billing/ledger/reconciliation.service.ts';
import { CapacityInvariantsService } from '../supply/capacity/capacity-invariants.service.ts';
import { ProcurementReconciliationService } from '../supply/economics/procurement-reconciliation.service.ts';
import { IdentityService } from '../supply/inventory/identity.service.ts';

const RECONCILIATION_TTL_MS = 60_000;
const MEASURED_ACCOUNTS = 500;
const BATCH = 10;

type Reconciliation = SupplyMetrics['reconciliation'];

@Injectable()
export class SupplyMetricsService {
  private readonly logger = new Logger('SupplyMetrics');
  private cached: { at: number; value: Promise<Reconciliation> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
    @Optional() @Inject(CLOCK) private readonly clock?: Clock,
  ) {}

  async read(): Promise<SupplyMetrics> {
    const now = this.now();
    const [capacity, inFlight, holds, sweeperLagSeconds, openIncidents] = await Promise.all([
      this.part('capacity', () => this.capacity()),
      this.part('requests in flight', () => this.inFlight()),
      this.part('holds', () => this.holds()),
      this.part('sweeper lag', () => this.sweeperLag(now)),
      this.part('incidents', () =>
        this.prisma.client.supplyIncident.count({ where: { status: { not: 'RESOLVED' } } }),
      ),
    ]);
    if (!this.cached || now.getTime() - this.cached.at >= RECONCILIATION_TTL_MS) {
      this.cached = { at: now.getTime(), value: this.reconcile() };
    }
    const { at, value } = this.cached;
    return {
      reconciledAt: new Date(at).toISOString(),
      capacity,
      inFlight,
      holds,
      sweeperLagSeconds,
      openIncidents,
      reconciliation: await value,
    };
  }

  private now(): Date {
    return this.clock?.now() ?? new Date();
  }

  private async part<T>(what: string, read: () => PromiseLike<T>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      this.logger.warn(`${what} not readable: ${describeError(error)}`);
      return null;
    }
  }

  private find<T>(token: Type<T> | symbol): T {
    return this.moduleRef.get<T>(token, { strict: false });
  }

  private async capacity(): Promise<NonNullable<SupplyMetrics['capacity']>> {
    const port = this.find<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
    const where = { state: { not: 'ARCHIVED' as const } };
    const accounts = await this.prisma.client.supplyAccount.count({ where });
    const measured = await this.prisma.client.supplyAccount.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'asc' },
      take: MEASURED_ACCOUNTS,
    });
    let admitting = 0;
    let highest: number | null = null;
    for (let i = 0; i < measured.length; i += BATCH) {
      const views = await port.availability(measured.slice(i, i + BATCH).map(({ id }) => id));
      for (const view of views.values()) {
        if (view.admits) admitting += 1;
        const used = view.tightest?.utilizationBps;
        if (used !== undefined && (highest === null || used > highest)) highest = used;
      }
    }
    return { accounts, admitting, highestUtilizationBps: highest };
  }

  /** The counter the concurrency limits are checked against. */
  private async inFlight(): Promise<number> {
    const { _sum } = await this.prisma.client.supplyCapacityScopeState.aggregate({
      where: { scope: 'ACCOUNT' },
      _sum: { inFlight: true },
    });
    return _sum.inFlight ?? 0;
  }

  private async holds(): Promise<NonNullable<SupplyMetrics['holds']>> {
    const db = this.prisma.client;
    const [held, reconcile, enforcement] = await Promise.all([
      db.supplyCapacityReservation.count({ where: { state: 'HELD' } }),
      db.supplyCapacityReservation.count({ where: { state: 'RECONCILE' } }),
      db.supplyEnforcementHold.count({ where: { liftedAt: null } }),
    ]);
    return { held, reconcile, enforcement };
  }

  private async sweeperLag(now: Date): Promise<number> {
    const oldest = await this.prisma.client.supplyCapacityReservation.findFirst({
      where: { state: 'HELD', expiresAt: { lt: now } },
      orderBy: { expiresAt: 'asc' },
      select: { expiresAt: true },
    });
    return oldest ? Math.floor((now.getTime() - oldest.expiresAt.getTime()) / 1_000) : 0;
  }

  private async reconcile(): Promise<Reconciliation> {
    const differences = (what: string, check: () => PromiseLike<unknown[]>) =>
      this.part(`${what} reconciliation`, async () => (await check()).length);
    const [ledger, procurement, capacity, inventory] = await Promise.all([
      differences('ledger', async () => this.find(ReconciliationService).findDifferences()),
      differences('procurement', async () =>
        this.find(ProcurementReconciliationService).findDifferences(),
      ),
      differences('capacity', async () => this.find(CapacityInvariantsService).check()),
      differences('inventory', async () => this.find(IdentityService).check()),
    ]);
    return { ledger, procurement, capacity, inventory };
  }
}
