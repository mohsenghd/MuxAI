// Operator-defined plans. A change creates a new immutable version; subscriptions keep theirs.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  formatNanoUsd,
  parseNanoUsd,
  planToolsOf,
  type AdminPlanDto,
  type AuditPort,
  type Clock,
  type PlanDto,
  type PlanInput,
  type PlanRateLimit,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { Plan, PlanVersion, Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction, type Tx } from '../database.ts';

@Injectable()
export class PlansService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  create(operator: SessionPrincipal | null, input: PlanInput): Promise<AdminPlanDto> {
    const now = this.clock.now();
    return inTransaction(this.prisma.client, async (tx) => {
      const plan = await tx.plan.create({ data: { createdAt: now } });
      const version = await tx.planVersion.create({
        data: { planId: plan.id, version: 1, ...this.columns(operator, input, now) },
      });
      await this.record(tx, operator, plan.id, 'plan.created', { version: 1, name: input.name });
      return toAdminPlanDto(plan, version);
    });
  }

  update(operator: SessionPrincipal, planId: string, input: PlanInput): Promise<AdminPlanDto> {
    return inTransaction(this.prisma.client, async (tx) => {
      // The increment locks the plan row, so concurrent edits get consecutive versions.
      const { count } = await tx.plan.updateMany({
        where: { id: planId },
        data: { currentVersion: { increment: 1 } },
      });
      if (count === 0) throw AppError.notFound('Plan not found');
      const plan = await tx.plan.findUniqueOrThrow({ where: { id: planId } });
      const version = await tx.planVersion.create({
        data: {
          planId,
          version: plan.currentVersion,
          ...this.columns(operator, input, this.clock.now()),
        },
      });
      await this.record(tx, operator, planId, 'plan.updated', {
        version: version.version,
        name: input.name,
      });
      return toAdminPlanDto(plan, version);
    });
  }

  setStatus(operator: SessionPrincipal, planId: string, active: boolean): Promise<AdminPlanDto> {
    return inTransaction(this.prisma.client, async (tx) => {
      const { count } = await tx.plan.updateMany({ where: { id: planId }, data: { active } });
      if (count === 0) throw AppError.notFound('Plan not found');
      const plan = await tx.plan.findUniqueOrThrow({ where: { id: planId } });
      const version = await tx.planVersion.findUniqueOrThrow({
        where: { planId_version: { planId, version: plan.currentVersion } },
      });
      await this.record(tx, operator, planId, active ? 'plan.activated' : 'plan.archived', {});
      return toAdminPlanDto(plan, version);
    });
  }

  async listForOperator(): Promise<AdminPlanDto[]> {
    return (await this.withCurrentVersion({})).map(({ plan, version }) =>
      toAdminPlanDto(plan, version),
    );
  }

  async listOnSale(): Promise<PlanDto[]> {
    return (await this.withCurrentVersion({ active: true })).map(({ version }) =>
      toPlanDto(version),
    );
  }

  /** Current version of a plan that can be bought or renewed. */
  async onSale(planId: string): Promise<PlanVersion> {
    const [found] = await this.withCurrentVersion({ id: planId, active: true });
    if (!found) throw AppError.conflict('PLAN_NOT_AVAILABLE', 'This plan is not available');
    return found.version;
  }

  private async withCurrentVersion(where: Prisma.PlanWhereInput) {
    const plans = await this.prisma.client.plan.findMany({
      where,
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return plans.flatMap(({ versions: [version], ...plan }) =>
      version ? [{ plan, version }] : [],
    );
  }

  private columns(operator: SessionPrincipal | null, input: PlanInput, now: Date) {
    const optional = (value: string | null) => (value === null ? null : parseNanoUsd(value));
    return {
      name: input.name,
      description: input.description,
      monthlyPrice: optional(input.monthlyPrice),
      annualPrice: optional(input.annualPrice),
      seatCount: input.seatCount,
      allowancePerSeat: parseNanoUsd(input.allowancePerSeat),
      allModels: input.allowedModels === null,
      allowedModels: input.allowedModels ?? [],
      rateLimits: input.rateLimits,
      tools: input.tools,
      renewalRule: input.renewalRule,
      apiCreditGrant: parseNanoUsd(input.apiCreditGrant),
      createdAt: now,
      createdByUserId: operator?.userId ?? null,
    };
  }

  private record(
    tx: Tx,
    principal: SessionPrincipal | null,
    planId: string,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: null,
        action,
        targetType: 'plan',
        targetId: planId,
        metadata,
      },
      { transaction: tx },
    );
  }
}

export function toPlanDto(version: PlanVersion): PlanDto {
  const optional = (value: bigint | null) => (value === null ? null : formatNanoUsd(value));
  return {
    id: version.planId,
    versionId: version.id,
    name: version.name,
    description: version.description,
    monthlyPrice: optional(version.monthlyPrice),
    annualPrice: optional(version.annualPrice),
    seatCount: version.seatCount,
    allowancePerSeat: formatNanoUsd(version.allowancePerSeat),
    allowedModels: version.allModels ? null : version.allowedModels,
    // Written only from validated plan input.
    rateLimits: version.rateLimits as unknown as PlanRateLimit[],
    tools: planToolsOf(version.tools),
    renewalRule: version.renewalRule,
    apiCreditGrant: formatNanoUsd(version.apiCreditGrant),
  };
}

function toAdminPlanDto(plan: Plan, version: PlanVersion): AdminPlanDto {
  return {
    ...toPlanDto(version),
    version: version.version,
    active: plan.active,
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  };
}
