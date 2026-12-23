// Spending caps on the workspace wallet at workspace, member and API key scope. Counters change
// only under the wallet row lock, in the same transaction as the hold or the settlement.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  BillingError,
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type AuditPort,
  type BudgetDto,
  type BudgetsDto,
  type Clock,
  type DirectoryPort,
  type NanoUsd,
  type SessionPrincipal,
} from '@muxai/contracts';
import { addMonths, startOfUtcMonth } from '@muxai/billing';
import { Prisma, type Budget, type BudgetPeriod } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { configuredThresholds, thresholdReached } from '../alerts/thresholds.ts';
import { inTransaction, type Tx } from '../database.ts';
import { LedgerService } from '../ledger/ledger.service.ts';

export interface Spender {
  workspaceId: string;
  userId: string | null;
  apiKeyId: string | null;
}

const SCOPE = { WORKSPACE: 'workspace', MEMBER: 'member', API_KEY: 'api_key' } as const;

@Injectable()
export class BudgetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** For closing a request: a key deleted meanwhile must not stop the settlement. */
  async keyLimitForAlerts(spender: Spender): Promise<NanoUsd | null> {
    try {
      return await this.keyLimit(spender);
    } catch {
      return null;
    }
  }

  /** The cap configured on the key; `null` = none. */
  async keyLimit(spender: Spender): Promise<NanoUsd | null> {
    if (!spender.apiKeyId) return null;
    return this.directory.getApiKeySpendingLimit(spender.workspaceId, spender.apiKeyId);
  }

  // ------------------------------------------------------------------ inside a reservation

  /** Check every applicable cap and count the hold. Returns the budgets that now include it. */
  async hold(
    tx: Tx,
    spender: Spender,
    amount: NanoUsd,
    keyLimit: NanoUsd | null,
    now: Date,
  ): Promise<string[]> {
    if (spender.apiKeyId) {
      // Counted for every key, so a cap added later applies to what the key already spent.
      await tx.budget.createMany({
        data: [
          {
            workspaceId: spender.workspaceId,
            scope: 'API_KEY',
            scopeId: spender.apiKeyId,
            periodStart: now,
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });
    }
    const budgets = await this.applicable(tx, spender, now);
    for (const budget of budgets) {
      const limit = budget.scope === 'API_KEY' ? keyLimit : budget.limitAmount;
      if (limit === null || budget.consumed + budget.reserved + amount <= limit) continue;
      const resetAt = resetOf(budget)?.toISOString();
      const details = {
        scope: SCOPE[budget.scope],
        // The figures of the workspace are for its admins; any member can run into this cap.
        ...(budget.scope === 'WORKSPACE'
          ? {}
          : {
              limit: formatNanoUsd(limit),
              remaining: formatNanoUsd(remainingOf(limit, budget)),
            }),
        ...(resetAt ? { resetAt } : {}),
      };
      throw budget.scope === 'API_KEY'
        ? new BillingError(
            'SPENDING_CAP_REACHED',
            'The spending cap of this API key is reached',
            details,
          )
        : new BillingError('BUDGET_EXCEEDED', `The ${details.scope} budget is exceeded`, details);
    }
    for (const budget of budgets) {
      await tx.budget.update({
        where: { id: budget.id },
        data: { ...rolled(budget), reserved: budget.reserved + amount },
      });
    }
    return budgets.map((budget) => budget.id);
  }

  /**
   * Close a hold: drop it from the budgets that counted it and add what was charged to every
   * budget that applies now, including one created while the request was running.
   */
  async close(
    tx: Tx,
    spender: Spender,
    held: { budgetIds: string[]; amount: NanoUsd },
    charged: NanoUsd,
    keyLimit: NanoUsd | null,
    now: Date,
  ): Promise<void> {
    const budgets = await this.applicable(tx, spender, now);
    const thresholds =
      charged > 0n && budgets.length > 0 ? (await configuredThresholds(tx)).budget : [];
    for (const budget of budgets) {
      const counted = held.budgetIds.includes(budget.id) ? held.amount : 0n;
      const consumed = budget.consumed + charged;
      const total = (budget.scope === 'API_KEY' ? keyLimit : budget.limitAmount) ?? 0n;
      const level = thresholdReached(consumed, total, thresholds);
      const crossed = level > budget.alertLevel;
      await tx.budget.update({
        where: { id: budget.id },
        data: {
          ...rolled(budget),
          reserved: budget.reserved - counted,
          consumed,
          ...(crossed ? { alertLevel: level } : {}),
        },
      });
      if (crossed) {
        await tx.billingAlert.create({
          data: {
            workspaceId: budget.workspaceId,
            kind: 'BUDGET',
            thresholdPercent: level,
            budgetScope: budget.scope,
            budgetScopeId: budget.scopeId,
            total,
            used: consumed,
            createdAt: now,
          },
        });
      }
    }
  }

  /** A usage refund gives the budget back while the period of the usage is still running. */
  async refund(
    tx: Tx,
    usage: Spender & { createdAt: Date },
    amount: NanoUsd,
    now: Date,
  ): Promise<void> {
    for (const budget of await this.applicable(tx, usage, now)) {
      if (usage.createdAt < budget.periodStart) continue;
      const consumed = budget.consumed > amount ? budget.consumed - amount : 0n;
      await tx.budget.update({
        where: { id: budget.id },
        data: { ...rolled(budget), consumed },
      });
    }
  }

  /** Locked rows, with `consumed` already reset when a monthly period has passed. */
  private async applicable(tx: Tx, spender: Spender, now: Date): Promise<Budget[]> {
    const { workspaceId, userId, apiKeyId } = spender;
    await tx.$queryRaw`
      SELECT id FROM budgets WHERE workspace_id = ${workspaceId} ORDER BY id FOR UPDATE`;
    const rows = await tx.budget.findMany({
      where: {
        workspaceId,
        OR: [
          { scope: 'WORKSPACE' },
          ...(userId ? [{ scope: 'MEMBER' as const, scopeId: userId }] : []),
          ...(apiKeyId ? [{ scope: 'API_KEY' as const, scopeId: apiKeyId }] : []),
        ],
      },
      orderBy: { scope: 'asc' },
    });
    return rows.map((row) => inCurrentPeriod(row, now));
  }

  // ------------------------------------------------------------------ administration

  async set(
    principal: SessionPrincipal,
    target: { scope: 'WORKSPACE' } | { scope: 'MEMBER'; userId: string },
    input: { limit: NanoUsd; period: BudgetPeriod },
  ): Promise<BudgetsDto> {
    const { workspaceId } = principal;
    if (
      target.scope === 'MEMBER' &&
      !(await this.directory.isActiveMember(workspaceId, target.userId))
    ) {
      throw AppError.badRequest(
        'NOT_A_MEMBER',
        'The user is not an active member of this workspace',
      );
    }
    const scopeId = target.scope === 'MEMBER' ? target.userId : workspaceId;
    const key = { workspaceId_scope_scopeId: { workspaceId, scope: target.scope, scopeId } };
    await inTransaction(this.prisma.client, async (tx) => {
      await this.ledger.lockWallet(tx, workspaceId);
      const now = this.clock.now();
      const current = await tx.budget.findUnique({ where: key });
      if (current?.period === input.period) {
        await tx.budget.update({ where: key, data: { limitAmount: input.limit, alertLevel: 0 } });
      } else {
        const periodStart = input.period === 'MONTHLY' ? startOfUtcMonth(now) : now;
        const counters = {
          limitAmount: input.limit,
          period: input.period,
          periodStart,
          alertLevel: 0,
          // A monthly cap set mid-month includes what was already spent this month.
          consumed:
            input.period === 'MONTHLY'
              ? await spentSince(tx, target.scope, workspaceId, scopeId, periodStart)
              : 0n,
        };
        await tx.budget.upsert({
          where: key,
          create: { workspaceId, scope: target.scope, scopeId, createdAt: now, ...counters },
          update: counters,
        });
      }
      await this.audit.record(
        {
          principal,
          workspaceId,
          action: 'budget.set',
          targetType: 'budget',
          targetId: scopeId,
          metadata: {
            scope: SCOPE[target.scope],
            limit: formatNanoUsd(input.limit),
            period: input.period,
          },
        },
        { transaction: tx },
      );
    });
    return this.list(principal);
  }

  async remove(
    principal: SessionPrincipal,
    target: { scope: 'WORKSPACE' } | { scope: 'MEMBER'; userId: string },
  ): Promise<BudgetsDto> {
    const { workspaceId } = principal;
    const scopeId = target.scope === 'MEMBER' ? target.userId : workspaceId;
    await inTransaction(this.prisma.client, async (tx) => {
      await this.ledger.lockWallet(tx, workspaceId);
      const { count } = await tx.budget.deleteMany({
        where: { workspaceId, scope: target.scope, scopeId },
      });
      if (count === 0) return;
      await this.audit.record(
        {
          principal,
          workspaceId,
          action: 'budget.removed',
          targetType: 'budget',
          targetId: scopeId,
          metadata: { scope: SCOPE[target.scope] },
        },
        { transaction: tx },
      );
    });
    return this.list(principal);
  }

  async list(principal: SessionPrincipal): Promise<BudgetsDto> {
    const { workspaceId } = principal;
    const now = this.clock.now();
    const [rows, wallet] = await Promise.all([
      this.prisma.client.budget.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.client.walletBalance.findUnique({ where: { workspaceId } }),
    ]);
    const budgets = rows.map((row) => inCurrentPeriod(row, now));
    const ids = (scope: Budget['scope']) =>
      budgets.filter((b) => b.scope === scope).map((b) => b.scopeId);
    const [users, keyNames] = await Promise.all([
      this.directory.getUsers(ids('MEMBER')),
      this.directory.getApiKeyNames(workspaceId, ids('API_KEY')),
    ]);
    const userNames = new Map(users.map((user) => [user.id, user.name]));

    const workspace = budgets.find((b) => b.scope === 'WORKSPACE');
    const members = budgets.filter((b) => b.scope === 'MEMBER');
    const apiKeys: BudgetDto[] = [];
    for (const budget of budgets) {
      if (budget.scope !== 'API_KEY' || !keyNames.has(budget.scopeId)) continue;
      const limit = await this.directory.getApiKeySpendingLimit(workspaceId, budget.scopeId);
      if (limit !== null)
        apiKeys.push(toBudgetDto(budget, limit, keyNames.get(budget.scopeId) ?? null));
    }
    const balance = wallet?.available ?? 0n;
    const allocated = members.reduce((sum, b) => sum + remainingOf(b.limitAmount ?? 0n, b), 0n);
    return {
      workspace: workspace ? toBudgetDto(workspace, workspace.limitAmount ?? 0n, null) : null,
      members: members.map((b) =>
        toBudgetDto(b, b.limitAmount ?? 0n, userNames.get(b.scopeId) ?? null),
      ),
      apiKeys,
      allocation: {
        available: formatNanoUsd(balance),
        allocated: formatNanoUsd(allocated),
        unallocated: formatNanoUsd(balance > allocated ? balance - allocated : 0n),
        overAllocated: allocated > balance,
      },
    };
  }

  async own(principal: SessionPrincipal): Promise<BudgetDto | null> {
    const { workspaceId, userId } = principal;
    const row = await this.prisma.client.budget.findUnique({
      where: { workspaceId_scope_scopeId: { workspaceId, scope: 'MEMBER', scopeId: userId } },
    });
    if (!row) return null;
    return toBudgetDto(inCurrentPeriod(row, this.clock.now()), row.limitAmount ?? 0n, null);
  }
}

function inCurrentPeriod(budget: Budget, now: Date): Budget {
  if (budget.period !== 'MONTHLY') return budget;
  const periodStart = startOfUtcMonth(now);
  return budget.periodStart < periodStart
    ? { ...budget, periodStart, consumed: 0n, alertLevel: 0 }
    : budget;
}

const rolled = (budget: Budget) => ({
  periodStart: budget.periodStart,
  consumed: budget.consumed,
  alertLevel: budget.alertLevel,
});

function resetOf(budget: Budget): Date | null {
  return budget.period === 'MONTHLY' ? addMonths(budget.periodStart, 1) : null;
}

function remainingOf(limit: NanoUsd, budget: Budget): NanoUsd {
  const left = limit - budget.consumed - budget.reserved;
  return left > 0n ? left : 0n;
}

function toBudgetDto(budget: Budget, limit: NanoUsd, name: string | null): BudgetDto {
  return {
    scope: SCOPE[budget.scope],
    scopeId: budget.scopeId,
    name,
    limit: formatNanoUsd(limit),
    consumed: formatNanoUsd(budget.consumed),
    reserved: formatNanoUsd(budget.reserved),
    remaining: formatNanoUsd(remainingOf(limit, budget)),
    overLimit: formatNanoUsd(budget.consumed > limit ? budget.consumed - limit : 0n),
    period: budget.period,
    resetAt: resetOf(budget)?.toISOString() ?? null,
  };
}

async function spentSince(
  tx: Tx,
  scope: 'WORKSPACE' | 'MEMBER',
  workspaceId: string,
  scopeId: string,
  since: Date,
): Promise<NanoUsd> {
  const member = scope === 'MEMBER' ? Prisma.sql`AND user_id = ${scopeId}` : Prisma.empty;
  const [row] = await tx.$queryRaw<{ total: string }[]>`
    SELECT COALESCE(SUM(charged - refunded), 0)::text AS total FROM usage_records
    WHERE workspace_id = ${workspaceId} AND funding::text = 'WALLET' AND created_at >= ${since} ${member}`;
  return BigInt(row?.total ?? '0');
}
