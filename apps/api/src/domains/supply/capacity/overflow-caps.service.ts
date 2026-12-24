// The operating limits of metered overflow, per account or group (D-P3-13). They are only ever
// tighter than the figure of the approved agreement, which `reserve` enforces beside them.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, CLOCK, formatNanoUsd, parseNanoUsd } from '@muxai/contracts';
import type {
  AuditPort,
  Clock,
  CreateOverflowCap,
  LowerOverflowCap,
  OverflowCapDto,
  Principal,
  UpdateOverflowCap,
} from '@muxai/contracts';
import type { SupplyOverflowCap } from '@muxai/database';
import { asSession } from '../../../common/auth/decorators.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AuthorsService } from './authors.service.ts';
import { overflowCapDto } from './capacity.dto.ts';
import { inTransaction, isUniqueViolation, type Tx } from './database.ts';
import { usedOf } from './overflow.ts';

@Injectable()
export class OverflowCapsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly authors: AuthorsService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async create(principal: Principal, input: CreateOverflowCap): Promise<OverflowCapDto> {
    const { scope, scopeId, reason } = input;
    const { userId } = asSession(principal);
    const figures = await this.agreementFigures(scope, scopeId);
    const capCost = parseNanoUsd(input.cap);
    const author = await this.authors.one(userId);
    try {
      return await inTransaction(this.prisma.client, async (tx) => {
        const open = await lockOpen(tx, scope, scopeId);
        const now = this.clock.now();
        const validFrom = input.validFrom ? new Date(input.validFrom) : now;
        const validTo = new Date(input.validTo);
        if (validTo <= now || validTo <= validFrom) throw periodIsOver();
        if (open) {
          if (open.validTo === null || open.validTo > now) throw exists(open.id);
          await tx.supplyOverflowCap.update({
            where: { id: open.id },
            data: { archivedAt: now, updatedAt: now },
          });
        }
        await assertWithin(tx, figures, capCost);
        const created = await tx.supplyOverflowCap.create({
          data: {
            scope,
            scopeId,
            capCost,
            validFrom,
            validTo,
            reason,
            createdByUserId: userId,
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.note(tx, principal, 'created', created, reason, {
          replaces: open?.id ?? null,
        });
        return overflowCapDto(created, capCost, author, now);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw exists(null);
      throw error;
    }
  }

  /** Keeps what was used: a higher figure in the same period does not start over. */
  async update(
    principal: Principal,
    id: string,
    { cap, validTo, reason }: UpdateOverflowCap,
  ): Promise<OverflowCapDto> {
    const { scope, scopeId } = await this.get(id);
    if (scope === 'AGREEMENT') throw ofAgreement();
    const figures = cap === undefined ? null : await this.agreementFigures(scope, scopeId);
    return this.change(principal, id, 'updated', reason, async (tx, row, now) => {
      const until = validTo === undefined ? row.validTo : new Date(validTo);
      if (validTo !== undefined && until && (until <= now || until <= row.validFrom)) {
        throw periodIsOver();
      }
      const capCost = cap === undefined ? row.capCost! : parseNanoUsd(cap);
      if (figures) await assertWithin(tx, figures, capCost - usedOf(row));
      return { capCost, validTo: until };
    });
  }

  /** Needs no proof, so it can only take away. Below what is used: nothing more is admitted. */
  lower(
    principal: Principal,
    id: string,
    { cap, reason }: LowerOverflowCap,
  ): Promise<OverflowCapDto> {
    return this.change(principal, id, 'lowered', reason, async (_tx, row) => {
      const capCost = parseNanoUsd(cap);
      if (capCost >= row.capCost!) {
        throw AppError.conflict('OVERFLOW_CAP_NOT_LOWER', 'This is not lower than the cap', {
          cap: formatNanoUsd(row.capCost!),
        });
      }
      return { capCost };
    });
  }

  archive(principal: Principal, id: string, reason: string): Promise<OverflowCapDto> {
    return this.change(principal, id, 'archived', reason, async (_tx, _row, now) => ({
      archivedAt: now,
    }));
  }

  private async get(id: string): Promise<SupplyOverflowCap> {
    const found = await this.prisma.client.supplyOverflowCap.findUnique({ where: { id } });
    if (!found) throw AppError.notFound('Overflow cap not found');
    return found;
  }

  private async change(
    principal: Principal,
    id: string,
    what: string,
    reason: string,
    decide: (
      tx: Tx,
      row: SupplyOverflowCap,
      now: Date,
    ) => Promise<Partial<Pick<SupplyOverflowCap, 'capCost' | 'validTo' | 'archivedAt'>>>,
  ): Promise<OverflowCapDto> {
    // The author of a cap never changes, so it can be read before the lock.
    const { createdByUserId } = await this.get(id);
    const author = (await this.authors.of([createdByUserId]))(createdByUserId);
    return inTransaction(this.prisma.client, async (tx) => {
      await tx.$queryRaw`SELECT id FROM supply_overflow_caps WHERE id = ${id} FOR UPDATE`;
      const row = await tx.supplyOverflowCap.findUniqueOrThrow({ where: { id } });
      if (row.scope === 'AGREEMENT') throw ofAgreement();
      if (row.archivedAt) {
        throw AppError.conflict('OVERFLOW_CAP_ARCHIVED', 'An archived cap does not change');
      }
      const now = this.clock.now();
      const updated = await tx.supplyOverflowCap.update({
        where: { id },
        data: { ...(await decide(tx, row, now)), updatedAt: now },
      });
      await this.note(tx, principal, what, updated, reason, {
        previousCap: row.capCost!.toString(),
        previousValidTo: row.validTo?.toISOString() ?? null,
      });
      return overflowCapDto(updated, updated.capCost, author, now);
    });
  }

  /** The figure of every agreement whose overflow the cap would limit. */
  private async agreementFigures(
    scope: 'ACCOUNT' | 'QUOTA_GROUP',
    scopeId: string,
  ): Promise<Map<string, bigint>> {
    const directory = this.scopes.directory();
    let accounts: { id: string; agreementId: string }[];
    if (scope === 'ACCOUNT') {
      const found = await this.scopes.of(scopeId);
      if (!found) throw unknownScope();
      accounts = [{ id: scopeId, agreementId: found.agreementId }];
    } else {
      if (!(await directory.quotaGroupExists(scopeId))) throw unknownScope();
      accounts = (await directory.accountSummaries()).filter(
        ({ archivedAt, quotaGroupIds }) => archivedAt === null && quotaGroupIds.includes(scopeId),
      );
    }
    const facts = await directory.overageFacts(accounts.map(({ id }) => id));
    const figures = new Map<string, bigint>();
    for (const { id, agreementId } of accounts) {
      const about = facts.get(id);
      if (about?.commercialMode === 'HYBRID' && about.overflowCap !== null) {
        figures.set(agreementId, about.overflowCap);
      }
    }
    if (figures.size === 0) {
      throw AppError.conflict(
        'OVERFLOW_NOT_AUTHORIZED',
        'No hybrid account under an agreement that authorizes an overflow',
      );
    }
    return figures;
  }

  private note(
    tx: Tx,
    principal: Principal,
    what: string,
    cap: SupplyOverflowCap,
    reason: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: null,
        action: `supply.overflow_cap_${what}`,
        targetType: 'supply_overflow_cap',
        targetId: cap.id,
        metadata: {
          scope: cap.scope,
          scopeId: cap.scopeId,
          cap: cap.capCost!.toString(),
          validFrom: cap.validFrom.toISOString(),
          validTo: cap.validTo?.toISOString() ?? null,
          reason,
          ...metadata,
        },
      },
      { transaction: tx },
    );
  }
}

async function lockOpen(
  tx: Tx,
  scope: SupplyOverflowCap['scope'],
  scopeId: string,
): Promise<SupplyOverflowCap | null> {
  await tx.$queryRaw`
    SELECT id FROM supply_overflow_caps
     WHERE scope = ${scope}::supply_quota_scope AND scope_id = ${scopeId} AND archived_at IS NULL
       FOR UPDATE`;
  return tx.supplyOverflowCap.findFirst({ where: { scope, scopeId, archivedAt: null } });
}

/**
 * A cap that could admit more than its agreements have left would promise what nobody approved. The
 * figure is of this moment; what binds a request is the agreement's own row.
 */
async function assertWithin(tx: Tx, figures: Map<string, bigint>, room: bigint): Promise<void> {
  const rows = await tx.supplyOverflowCap.findMany({
    where: { scope: 'AGREEMENT', scopeId: { in: [...figures.keys()] } },
  });
  let left = 0n;
  for (const [agreementId, figure] of figures) {
    const row = rows.find(({ scopeId }) => scopeId === agreementId);
    const rest = figure - (row ? usedOf(row) : 0n);
    if (rest > 0n) left += rest;
  }
  if (room > left) {
    throw AppError.conflict(
      'OVERFLOW_CAP_ABOVE_AGREEMENT',
      'The agreement leaves less than this for overflow',
      { left: formatNanoUsd(left) },
    );
  }
}

const exists = (capId: string | null): AppError =>
  AppError.conflict('OVERFLOW_CAP_EXISTS', 'This scope has an overflow cap already', {
    ...(capId === null ? {} : { capId }),
  });
const ofAgreement = (): AppError =>
  AppError.conflict(
    'OVERFLOW_CAP_OF_AGREEMENT',
    'The figure of an agreement changes with a new approval',
  );
const periodIsOver = (): AppError =>
  AppError.badRequest('VALIDATION_ERROR', 'validTo must be in the future and after validFrom');
const unknownScope = (): AppError =>
  AppError.badRequest('UNKNOWN_REFERENCE', 'The scope of this cap does not exist', {
    field: 'scopeId',
  });
