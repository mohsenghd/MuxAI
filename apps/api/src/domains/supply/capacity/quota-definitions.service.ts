import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, CLOCK } from '@muxai/contracts';
import type {
  AuditPort,
  Clock,
  CreateQuotaDefinition,
  Principal,
  QuotaScope,
  UpdateQuotaDefinition,
} from '@muxai/contracts';
import type { SupplyQuotaDefinition } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { inTransaction, type Tx } from './database.ts';
import { openWithEarlierUsage } from './opening-usage.ts';
import { loadStates, lockDefinitions, openWindow } from './quota-state.ts';
import { isTimeZone } from './window-bounds.ts';

@Injectable()
export class QuotaDefinitionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async get(id: string): Promise<SupplyQuotaDefinition> {
    const found = await this.prisma.client.supplyQuotaDefinition.findUnique({ where: { id } });
    if (!found) throw notFound();
    return found;
  }

  async create(principal: Principal, input: CreateQuotaDefinition): Promise<SupplyQuotaDefinition> {
    const { window, allowance, ...rest } = input;
    if (window.kind === 'CALENDAR' && !isTimeZone(window.timeZone)) {
      throw AppError.badRequest('UNKNOWN_REFERENCE', 'Unknown time zone', {
        field: 'window.timeZone',
      });
    }
    await this.assertScope(input.scope, input.scopeId);
    const now = this.clock.now();
    if (window.kind === 'SUPPLIER_SCHEDULE' && window.nextResetAt) {
      assertFuture(window.nextResetAt, now);
    }
    return inTransaction(this.prisma.client, async (tx) => {
      if (window.kind === 'FIXED' && !window.renews) await assertNoBundle(tx, input);
      const created = await tx.supplyQuotaDefinition.create({
        data: {
          ...rest,
          syncExpected: rest.syncExpected,
          staleAfterSeconds: staleAfter(rest),
          allowance: BigInt(allowance),
          ...windowColumns(window),
          createdByUserId: principal.kind === 'session' ? principal.userId : null,
          createdAt: now,
          updatedAt: now,
        },
      });
      const alreadyUsed = await openWithEarlierUsage(tx, created, now);
      await this.note(tx, principal, 'created', created, {
        ...input,
        ...(alreadyUsed > 0n ? { alreadyUsed: alreadyUsed.toString() } : {}),
      });
      return created;
    });
  }

  async update(
    principal: Principal,
    id: string,
    input: UpdateQuotaDefinition,
  ): Promise<SupplyQuotaDefinition> {
    const { allowance, nextResetAt, ...settings } = input;
    return inTransaction(this.prisma.client, async (tx) => {
      const [current] = await lockDefinitions(tx, null, null, [id]);
      if (!current) throw notFound();
      if (current.archivedAt) throw archived();
      const now = this.clock.now();
      const changes = Object.fromEntries(
        Object.entries(settings).filter(([, value]) => value !== undefined),
      );
      if (nextResetAt !== undefined) {
        if (current.windowKind !== 'SUPPLIER_SCHEDULE') {
          throw AppError.badRequest('VALIDATION_ERROR', 'Only a supplier schedule has a set reset');
        }
        assertFuture(nextResetAt, now);
        const [state] = await loadStates(tx, [current], now);
        if (state && (state.row ?? state.ended)) {
          const open = await openWindow(tx, state, now);
          await tx.supplyQuotaWindow.update({
            where: { id: open.id },
            data: { endsAt: new Date(nextResetAt) },
          });
        }
      }
      const updated = await tx.supplyQuotaDefinition.update({
        where: { id },
        data: {
          ...changes,
          staleAfterSeconds: staleAfter({ ...current, ...changes }),
          ...(allowance === undefined ? {} : { allowance: BigInt(allowance) }),
          ...(nextResetAt === undefined ? {} : { nextResetAt: new Date(nextResetAt) }),
          updatedAt: now,
        },
      });
      await this.note(tx, principal, 'updated', updated, { changes: input });
      return updated;
    });
  }

  /**
   * The limit stops applying. Its history and the holds on it stay. While the supplier says that it
   * is used up, that word stands: a limit is not archived to get around it.
   */
  async archive(principal: Principal, id: string): Promise<SupplyQuotaDefinition> {
    return inTransaction(this.prisma.client, async (tx) => {
      const [current] = await lockDefinitions(tx, null, null, [id]);
      if (!current) throw notFound();
      if (current.archivedAt) throw archived();
      const now = this.clock.now();
      const [state] = await loadStates(tx, [current], now);
      if (state?.exhaustedUntil) {
        throw AppError.conflict(
          'LIMIT_EXHAUSTED',
          'The supplier says that this limit is used up; it can be archived after its reset',
          { until: state.exhaustedUntil.toISOString() },
        );
      }
      const updated = await tx.supplyQuotaDefinition.update({
        where: { id },
        data: { archivedAt: now, updatedAt: now },
      });
      await this.note(tx, principal, 'archived', updated, {});
      return updated;
    });
  }

  /** A mistyped scope would be a limit that silently never applies. */
  async assertScope(scope: QuotaScope, scopeId: string): Promise<void> {
    const directory = this.scopes.directory();
    let known: boolean;
    if (scope === 'ACCOUNT') known = (await directory.capacityScopes(scopeId)) !== null;
    else if (scope === 'AGREEMENT') known = (await directory.agreement(scopeId)) !== null;
    else known = await directory.quotaGroupExists(scopeId);
    if (!known) {
      throw AppError.badRequest('UNKNOWN_REFERENCE', 'The scope of this limit does not exist', {
        field: 'scopeId',
      });
    }
  }

  private note(
    tx: Tx,
    principal: Principal,
    what: string,
    definition: SupplyQuotaDefinition,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: null,
        action: `supply.quota_definition_${what}`,
        targetType: 'supply_quota_definition',
        targetId: definition.id,
        metadata: { scope: definition.scope, scopeId: definition.scopeId, ...metadata },
      },
      { transaction: tx },
    );
  }
}

/** A second bundle beside the first would not add to it: a request has to fit into both. */
async function assertNoBundle(
  tx: Tx,
  { scope, scopeId, unit, modelIds }: CreateQuotaDefinition,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`supply.bundle:${scope}:${scopeId}:${unit}`}, 0))`;
  const open = await tx.supplyQuotaDefinition.findMany({
    where: { scope, scopeId, unit, renews: false, archivedAt: null },
    select: { id: true, modelIds: true },
  });
  const models = new Set(modelIds);
  const same = open.find(
    (other) =>
      new Set(other.modelIds).size === models.size && other.modelIds.every((id) => models.has(id)),
  );
  if (same) {
    throw AppError.conflict('BUNDLE_EXISTS', 'This limit has a bundle already', {
      definitionId: same.id,
    });
  }
}

type WindowInput = CreateQuotaDefinition['window'];

function windowColumns(window: WindowInput) {
  const { kind: windowKind } = window;
  switch (window.kind) {
    case 'FIXED':
      return {
        windowKind,
        windowSeconds: window.seconds,
        anchorAt: new Date(window.anchorAt ?? 0),
        renews: window.renews,
      };
    case 'ROLLING':
      return {
        windowKind,
        windowSeconds: window.seconds,
        bucketSeconds: window.bucketSeconds ?? Math.ceil(window.seconds / 60),
      };
    case 'CALENDAR':
      return {
        windowKind,
        calendarUnit: window.unit,
        timeZone: window.timeZone,
        anchorDay: window.anchorDay ?? 1,
      };
    case 'SUPPLIER_SCHEDULE':
      return {
        windowKind,
        nextResetAt: window.nextResetAt === null ? null : new Date(window.nextResetAt),
      };
  }
}

function staleAfter(s: { syncExpected: boolean; staleAfterSeconds: number | null }): number | null {
  if (s.syncExpected && s.staleAfterSeconds === null) {
    throw AppError.badRequest('VALIDATION_ERROR', 'staleAfterSeconds is needed with syncExpected');
  }
  return s.staleAfterSeconds;
}

function assertFuture(value: string, now: Date): void {
  if (new Date(value) <= now) {
    throw AppError.badRequest('VALIDATION_ERROR', 'nextResetAt must be in the future');
  }
}

const notFound = (): AppError => AppError.notFound('Quota definition not found');
const archived = (): AppError =>
  AppError.conflict('QUOTA_ARCHIVED', 'An archived quota definition does not change');
