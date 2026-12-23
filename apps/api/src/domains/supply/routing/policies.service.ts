// Versions of routing policies: draft -> active -> retired. What is active never changes; a change is
// a new version. The database enforces the same (sql/30-routing.sql).
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  DIRECTORY_PORT,
  ROUTING_STRATEGIES,
  routingPolicyConfigSchema,
  routingPolicyProblem,
} from '@muxai/contracts';
import type {
  ApiPage,
  Clock,
  CreateRoutingPolicy,
  DirectoryPort,
  ReasonCode,
  RoutingPolicyDto,
  RoutingPolicyQuery,
  SessionPrincipal,
  UpdateRoutingPolicy,
} from '@muxai/contracts';
import { Prisma, type SupplyRoutingPolicy } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditedChanges, type Note } from '../../gateway/admin/audited-changes.service.ts';
import { RoutingPoliciesService } from '../../gateway/supply/routing-policies.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';
import { actionOf, refused, userNames } from './support.ts';

type Tx = Prisma.TransactionClient;
type Scope = Pick<SupplyRoutingPolicy, 'scope' | 'scopeId'>;

@Injectable()
export class PoliciesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
    private readonly active: RoutingPoliciesService,
    private readonly ports: SupplyPorts,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: RoutingPolicyQuery): Promise<ApiPage<RoutingPolicyDto>> {
    const { cursor, limit, scope, scopeId, status } = query;
    const rows = await this.prisma.client.supplyRoutingPolicy.findMany({
      where: {
        ...(scope ? { scope } : {}),
        ...(scopeId ? { scopeId } : {}),
        ...(status ? { status } : {}),
        ...afterCursor('createdAt', cursor),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const dto = await this.mapper(rows);
    return toPage(rows, limit, (row) => row.createdAt, dto);
  }

  async get(id: string): Promise<RoutingPolicyDto> {
    const row = await this.find(id);
    return (await this.mapper([row]))(row);
  }

  async find(id: string): Promise<SupplyRoutingPolicy> {
    const row = await this.prisma.client.supplyRoutingPolicy.findUnique({ where: { id } });
    if (!row) throw AppError.notFound('Routing policy not found');
    return row;
  }

  async create(principal: SessionPrincipal, input: CreateRoutingPolicy): Promise<RoutingPolicyDto> {
    const { scope, scopeId, strategy, config, note: text } = input;
    await this.assertScopeExists(input);
    const id = await this.changes.run(principal, async (tx, note) => {
      await lock(tx, input);
      const { _max } = await tx.supplyRoutingPolicy.aggregate({
        where: { scope, scopeId },
        _max: { version: true },
      });
      const row = await tx.supplyRoutingPolicy.create({
        data: {
          scope,
          scopeId,
          version: (_max.version ?? 0) + 1,
          strategy,
          config,
          note: text,
          createdByUserId: principal.userId,
          createdAt: this.clock.now(),
        },
      });
      await trail(note, 'supply.routing_policy.created', row);
      return row.id;
    });
    return this.get(id);
  }

  update(
    principal: SessionPrincipal,
    id: string,
    input: UpdateRoutingPolicy,
  ): Promise<RoutingPolicyDto> {
    return this.change(principal, id, 'edit', async (tx, row, note) => {
      const strategy = input.strategy ?? row.strategy;
      const config = input.config ?? routingPolicyConfigSchema.parse(row.config);
      const problem = routingPolicyProblem(row.scope, strategy, config);
      if (problem) {
        throw AppError.badRequest(
          'VALIDATION_ERROR',
          `${problem.path.join('.')}: ${problem.message}`,
        );
      }
      const next = await tx.supplyRoutingPolicy.update({
        where: { id },
        data: { strategy, config, ...(input.note === undefined ? {} : { note: input.note }) },
      });
      await trail(note, 'supply.routing_policy.updated', next);
    });
  }

  discard(principal: SessionPrincipal, id: string): Promise<RoutingPolicyDto> {
    return this.change(principal, id, 'discard', async (tx, row, note) => {
      await tx.supplyRoutingPolicy.update({
        where: { id },
        data: { status: 'RETIRED', retiredAt: this.clock.now() },
      });
      await trail(note, 'supply.routing_policy.discarded', row);
    });
  }

  async activate(principal: SessionPrincipal, id: string): Promise<RoutingPolicyDto> {
    for (;;) {
      try {
        return await this.activateChecked(principal, await this.find(id));
      } catch (error) {
        if (!(error instanceof DraftEditedError)) throw error;
      }
    }
  }

  /**
   * The pool and its agreements are read before the transaction: with the lock in hand, waiting for
   * a second connection could wait for ever. They are not locked either way, and every selection
   * checks them again.
   */
  private async activateChecked(
    principal: SessionPrincipal,
    draft: SupplyRoutingPolicy,
  ): Promise<RoutingPolicyDto> {
    const { id } = draft;
    const problem = await this.activationProblem(draft);
    const result = await this.change(principal, id, 'activate', async (tx, row, note) => {
      if (row.strategy !== draft.strategy) throw new DraftEditedError();
      if (problem) throw refused('activate', problem);
      const now = this.clock.now();
      const activeKey = `${row.scope}:${row.scopeId}`;
      const before = await tx.supplyRoutingPolicy.findUnique({ where: { activeKey } });
      if (before) {
        await tx.supplyRoutingPolicy.update({
          where: { id: before.id },
          data: { status: 'RETIRED', activeKey: null, retiredAt: now },
        });
      }
      await tx.supplyRoutingPolicy.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          activeKey,
          activatedAt: now,
          activatedByUserId: principal.userId,
        },
      });
      await trail(note, 'supply.routing_policy.activated', row, {
        replacedVersion: before?.version ?? null,
      });
    });
    await this.active.changed();
    return result;
  }

  /**
   * Why the draft cannot go live as things are, or `null`. Members that join the pool later are
   * checked at every selection, where a strategy their agreement does not permit excludes them.
   */
  async activationProblem(policy: SupplyRoutingPolicy): Promise<ReasonCode | null> {
    if (policy.scope !== 'POOL') return null;
    const { directory } = this.ports;
    if (!directory || !(await this.poolExists(policy.scopeId)))
      return { code: 'POOL_NOT_AVAILABLE' };
    const members = await this.membersOf(policy.scopeId);
    const agreementIds = [...new Set(members.map((member) => member.agreementId))].sort();
    const against: string[] = [];
    for (const agreementId of agreementIds) {
      const agreement = await directory.agreement(agreementId);
      const permitted: readonly string[] =
        agreement?.permittedRoutingStrategies ?? ROUTING_STRATEGIES;
      if (!agreement || !permitted.includes(policy.strategy)) against.push(agreementId);
    }
    return against.length === 0
      ? null
      : {
          code: 'STRATEGY_NOT_PERMITTED',
          params: { strategy: policy.strategy, agreements: against.join(', ') },
        };
  }

  private async membersOf(poolId: string) {
    const accounts = (await this.ports.directory?.accountSummaries()) ?? [];
    return accounts.filter(({ archivedAt, poolIds }) => !archivedAt && poolIds.includes(poolId));
  }

  /** A pool may get its policy before its first account. */
  private async poolExists(poolId: string): Promise<boolean> {
    const pools = (await this.ports.directory?.pools([poolId])) ?? [];
    return pools.some(({ id, status }) => id === poolId && status !== 'ARCHIVED');
  }

  private async assertScopeExists({ scope, scopeId }: Scope): Promise<void> {
    if (scope === 'POOL') {
      if (!(await this.poolExists(scopeId))) throw AppError.notFound('Pool not found');
    } else if ((await this.prisma.client.aiModel.count({ where: { id: scopeId } })) === 0) {
      throw AppError.notFound('Model not found');
    }
  }

  /** Changes of one scope wait for each other, and only a draft can change. */
  private async change(
    principal: SessionPrincipal,
    id: string,
    action: string,
    work: (tx: Tx, row: SupplyRoutingPolicy, note: Note) => Promise<void>,
  ): Promise<RoutingPolicyDto> {
    const scope = await this.find(id);
    await this.changes.run(principal, async (tx, note) => {
      await lock(tx, scope);
      const row = await tx.supplyRoutingPolicy.findUniqueOrThrow({ where: { id } });
      const reason = onlyDraft(row);
      if (reason) throw refused(action, reason);
      await work(tx, row, note);
    });
    return this.get(id);
  }

  private async mapper(rows: SupplyRoutingPolicy[]) {
    const user = await userNames(
      this.directory,
      rows.flatMap((row) => [row.createdByUserId, row.activatedByUserId]),
    );
    return (row: SupplyRoutingPolicy): RoutingPolicyDto => ({
      id: row.id,
      scope: row.scope,
      scopeId: row.scopeId,
      version: row.version,
      strategy: row.strategy as RoutingPolicyDto['strategy'],
      config: routingPolicyConfigSchema.parse(row.config),
      note: row.note,
      status: row.status,
      createdBy: user(row.createdByUserId),
      createdAt: row.createdAt.toISOString(),
      activatedBy: user(row.activatedByUserId),
      activatedAt: row.activatedAt?.toISOString() ?? null,
      retiredAt: row.retiredAt?.toISOString() ?? null,
      allowedActions: ['edit', 'preview', 'activate', 'discard'].map((action) =>
        actionOf(action, onlyDraft(row)),
      ),
    });
  }
}

/** The draft has another strategy than the one that was checked. */
class DraftEditedError extends Error {}

const onlyDraft = ({ status }: SupplyRoutingPolicy): ReasonCode | null =>
  status === 'DRAFT' ? null : { code: 'POLICY_STATUS', params: { status } };

const lock = (tx: Tx, { scope, scopeId }: Scope): Promise<number> =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`routing-policy:${scope}:${scopeId}`}, 0))`;

const trail = (
  note: Note,
  action: string,
  row: SupplyRoutingPolicy,
  extra: Record<string, unknown> = {},
): Promise<void> =>
  note({
    action,
    targetType: 'supply_routing_policy',
    targetId: row.id,
    metadata: {
      scope: row.scope,
      scopeId: row.scopeId,
      version: row.version,
      strategy: row.strategy,
      config: row.config,
      ...extra,
    },
  });
