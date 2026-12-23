// Supply accounts: one purchased subscription or capacity allocation each. Archived, never deleted.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  SUPPLY_CAPACITY_PORT,
  SUPPLY_CONNECTION_PORT,
  type ApiPage,
  type CreateSupplyAccount,
  type PageQuery,
  type Principal,
  type ReasonCode,
  type SupplyAccountDto,
  type SupplyAccountEventDto,
  type SupplyAccountQuery,
  type SupplyCapacityPort,
  type SupplyConnectionPort,
  type SupplyQuotaRefreshDto,
  type SupplyVerificationDto,
  type TransitionAccount,
  type UpdateSupplyAccount,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { redactText } from '../../../common/logging/redact.ts';
import {
  accountActions,
  OPERATOR_TARGETS,
  operatorTransitionRefusal,
  routingRefusal,
  type AccountFacts,
} from './account-lifecycle.ts';
import { CredentialsService } from './credentials.service.ts';
import { byOperator, LifecycleService, lockAccount } from './lifecycle.service.ts';
import {
  defined,
  InventoryWork,
  iso,
  refused,
  requirePort,
  unknownReference,
  type Tx,
  type Work,
} from './support.ts';

const include = (now: Date) =>
  ({
    supplier: { select: { name: true } },
    agreement: { select: { name: true, status: true, capacitySharing: true } },
    plan: { select: { name: true } },
    memberships: { select: { poolId: true }, orderBy: { poolId: 'asc' } },
    terms: {
      where: { startsAt: { lte: now }, endsAt: { gt: now } },
      select: { id: true, startsAt: true, endsAt: true },
    },
  }) as const satisfies Prisma.SupplyAccountInclude;
type Row = Prisma.SupplyAccountGetPayload<{ include: ReturnType<typeof include> }>;

@Injectable()
export class AccountsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly lifecycle: LifecycleService,
    private readonly credentials: CredentialsService,
    @Optional() @Inject(SUPPLY_CAPACITY_PORT) private readonly capacity?: SupplyCapacityPort,
    @Optional() @Inject(SUPPLY_CONNECTION_PORT) private readonly connection?: SupplyConnectionPort,
  ) {}

  async list(query: SupplyAccountQuery): Promise<ApiPage<SupplyAccountDto>> {
    const now = this.work.now();
    const byName = query.sort === 'name';
    const contains = { contains: query.search ?? '', mode: 'insensitive' as const };
    const rows = await this.work.db.supplyAccount.findMany({
      where: {
        AND: [
          defined({
            supplierId: query.supplierId,
            agreementId: query.agreementId,
            providerId: query.providerId,
            planId: query.planId,
            quotaGroupId: query.quotaGroupId,
            dedicatedWorkspaceId: query.dedicatedWorkspaceId,
            supplyType: query.supplyType,
            state: query.state,
            routingEnabled: query.routingEnabled,
          }),
          query.includeArchived || query.state === 'ARCHIVED' ? {} : { archivedAt: null },
          query.poolId ? { memberships: { some: { poolId: query.poolId } } } : {},
          query.expiresBefore
            ? {
                terms: {
                  some: {
                    startsAt: { lte: now },
                    endsAt: { gt: now, lt: new Date(query.expiresBefore) },
                  },
                },
              }
            : {},
          query.search
            ? {
                OR: [
                  { displayName: contains },
                  { supplierAccountReference: contains },
                  { id: query.search },
                ],
              }
            : {},
          byName ? afterName(query.cursor) : afterCursor('createdAt', query.cursor),
        ],
      },
      include: include(now),
      orderBy: byName
        ? [{ displayName: 'asc' }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    if (!byName) return toPage(rows, query.limit, (row) => row.createdAt, toDto);
    const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
    return {
      data: rows.slice(0, query.limit).map(toDto),
      nextCursor: last
        ? Buffer.from(JSON.stringify([last.displayName, last.id])).toString('base64url')
        : null,
    };
  }

  async get(id: string): Promise<SupplyAccountDto> {
    return toDto(await this.find(this.work.db, id));
  }

  async create(principal: Principal, input: CreateSupplyAccount): Promise<SupplyAccountDto> {
    const agreement = await this.work.db.supplierAgreement.findUnique({
      where: { id: input.agreementId },
    });
    if (!agreement) throw unknownReference('agreementId');
    if (agreement.status === 'TERMINATED' || agreement.status === 'EXPIRED')
      throw refused('create', { code: 'AGREEMENT_STATUS', params: { status: agreement.status } });
    const { displayName, agreementId, providerId, supplyType, ...fields } = input;
    await this.assertReferences(agreement.supplierId, agreementId, fields);
    const id = await this.work.run(principal, async ({ tx, note }) => {
      const now = this.work.now();
      const row = await tx.supplyAccount.create({
        data: {
          displayName,
          agreementId,
          supplierId: agreement.supplierId,
          providerId,
          supplyType,
          stateChangedAt: now,
          ...columns(fields),
        },
      });
      await tx.supplyAccountEvent.create({
        data: {
          accountId: row.id,
          toState: 'PENDING_SETUP',
          causeKind: 'operator',
          actorUserId: principal.kind === 'session' ? principal.userId : null,
          reason: 'account_created',
          occurredAt: now,
        },
      });
      await note('supply.account.created', 'supply_account', row.id, {
        displayName,
        agreementId,
        providerId,
        supplyType,
        changes: withoutEmail(fields),
      });
      return row.id;
    });
    return this.get(id);
  }

  async update(
    principal: Principal,
    id: string,
    input: UpdateSupplyAccount,
  ): Promise<SupplyAccountDto> {
    const before = await this.find(this.work.db, id);
    await this.assertReferences(before.supplierId, before.agreementId, input);
    return this.change(principal, id, 'edit', async (work, row) => {
      const { displayName, providerId, ...fields } = input;
      const moved = providerId !== undefined && providerId !== row.providerId;
      // A stored key must never be sent to a connection it was not entered for.
      if (moved && !['PENDING_SETUP', 'PENDING_VERIFICATION'].includes(row.state))
        throw AppError.conflict(
          'CONNECTION_IN_USE',
          'The connection can change only before the account is verified.',
        );
      if (moved) await this.credentials.detach(work.tx, row);
      await work.tx.supplyAccount.update({
        where: { id },
        data: { ...defined({ displayName, providerId }), ...columns(fields) },
      });
      const after = await this.find(work.tx, id);
      if (after.routingEnabled) {
        const refusal = routingRefusal(factsOf(after));
        // Only what this edit broke; a suspended agreement does not block other edits.
        if (refusal?.code === 'DEDICATED_WORKSPACE_REQUIRED') throw refused('edit', refusal);
      }
      await work.note('supply.account.updated', 'supply_account', id, {
        changes: { ...withoutEmail(input) },
        credentialRemoved: moved && row.credentialId !== null,
      });
    });
  }

  setRouting(principal: Principal, id: string, enabled: boolean): Promise<SupplyAccountDto> {
    return this.change(
      principal,
      id,
      enabled ? 'enable_routing' : 'disable_routing',
      async ({ tx, note }) => {
        await tx.supplyAccount.update({ where: { id }, data: { routingEnabled: enabled } });
        await note(
          enabled ? 'supply.account.routing_enabled' : 'supply.account.routing_disabled',
          'supply_account',
          id,
        );
      },
    );
  }

  async transition(
    principal: Principal,
    id: string,
    { to, reason }: TransitionAccount,
  ): Promise<SupplyAccountDto> {
    const action = `transition:${to}`;
    const target = OPERATOR_TARGETS.find((state) => state === to);
    // Measured states are set by the engine; archiving has its own endpoint and check.
    if (!target) throw refused(action, { code: 'TRANSITION_NOT_ALLOWED', params: { to } });
    return this.change(principal, id, null, async (work, row) => {
      const refusal = operatorTransitionRefusal(factsOf(row), target);
      if (refusal) throw refused(action, refusal);
      await this.lifecycle.apply(work, id, target, byOperator(principal, reason));
    });
  }

  archive(principal: Principal, id: string, reason: string): Promise<SupplyAccountDto> {
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    return this.change(principal, id, 'archive', async (work) => {
      const held = await capacity.heldCount(id);
      if (held > 0)
        throw AppError.conflict('CAPACITY_HELD', 'Requests are still running on this account.', {
          held,
        });
      await this.lifecycle.apply(work, id, 'ARCHIVED', byOperator(principal, reason));
      await work.tx.supplyPoolMember.updateMany({
        where: { accountId: id },
        data: { enabled: false },
      });
    });
  }

  /** Connectivity only: a success never approves an agreement. */
  async verify(principal: Principal, id: string): Promise<SupplyVerificationDto> {
    const connection = requirePort(this.connection, 'SupplyConnectionPort');
    const before = await this.assertAction(id, 'verify');
    const stamp = await this.credentials.stamp(before.credentialId);
    const result = await connection.validate(id);
    const detail = result.detail === undefined ? null : redactText(result.detail).slice(0, 500);
    const account = await this.change(principal, id, 'verify', async (work, row) => {
      if (
        row.credentialId !== before.credentialId ||
        (await this.credentials.stamp(row.credentialId)) !== stamp
      )
        throw AppError.conflict('CREDENTIAL_CHANGED', 'The credential was replaced meanwhile.');
      await work.tx.supplyAccount.update({
        where: { id },
        data: { lastVerifiedAt: this.work.now(), lastVerificationOk: result.ok },
      });
      await work.note('supply.account.verified', 'supply_account', id, {
        ok: result.ok,
        failureClass: result.failureClass ?? null,
      });
      if (result.ok)
        await this.lifecycle.apply(
          work,
          id,
          'READY',
          { ...byOperator(principal, 'connection_verified'), kind: 'verification' },
          ['PENDING_VERIFICATION'],
        );
    });
    return { ok: result.ok, failureClass: result.failureClass ?? null, detail, account };
  }

  async refreshQuota(principal: Principal, id: string): Promise<SupplyQuotaRefreshDto> {
    const connection = requirePort(this.connection, 'SupplyConnectionPort');
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    await this.assertAction(id, 'refresh_quota');
    const report = await connection.fetchQuota(id);
    if (!report.supported)
      return { supported: false, reason: report.reason, windows: 0, account: await this.get(id) };
    await capacity.recordSnapshot(id, report.value);
    const windows = report.value.windows.length;
    await this.work.run(principal, async ({ tx, note }) => {
      await tx.supplyAccount.update({ where: { id }, data: { lastQuotaSyncAt: this.work.now() } });
      await note('supply.account.quota_refreshed', 'supply_account', id, { windows });
    });
    return { supported: true, reason: null, windows, account: await this.get(id) };
  }

  async events(id: string, page: PageQuery): Promise<ApiPage<SupplyAccountEventDto>> {
    await this.find(this.work.db, id);
    const rows = await this.work.db.supplyAccountEvent.findMany({
      where: { accountId: id, ...afterCursor('occurredAt', page.cursor) },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
    });
    return toPage(
      rows,
      page.limit,
      (row) => row.occurredAt,
      (row) => ({
        id: row.id,
        fromState: row.fromState,
        toState: row.toState,
        causeKind: row.causeKind,
        actorUserId: row.actorUserId,
        reason: row.reason,
        incidentId: row.incidentId,
        occurredAt: row.occurredAt.toISOString(),
      }),
    );
  }

  /** Locks the account, checks the action against the same table the DTO shows, applies. */
  private async change(
    principal: Principal,
    id: string,
    action: string | null,
    apply: (work: Work, row: Row) => Promise<void>,
  ): Promise<SupplyAccountDto> {
    await this.work.run(principal, async (work) => {
      await lockAccount(work.tx, id);
      const row = await this.find(work.tx, id);
      if (action !== null) assertAllowed(row, action);
      await apply(work, row);
    });
    return this.get(id);
  }

  private async assertAction(id: string, action: string): Promise<Row> {
    const row = await this.find(this.work.db, id);
    assertAllowed(row, action);
    return row;
  }

  private async find(db: Tx, id: string): Promise<Row> {
    const row = await db.supplyAccount.findUnique({
      where: { id },
      include: include(this.work.now()),
    });
    if (!row) throw AppError.notFound();
    return row;
  }

  private async assertReferences(
    supplierId: string,
    agreementId: string,
    input: Pick<UpdateSupplyAccount, 'planId' | 'quotaGroupId' | 'dedicatedWorkspaceId'>,
  ): Promise<void> {
    const db = this.work.db;
    if (
      input.planId &&
      !(await db.supplyPlan.findFirst({ where: { id: input.planId, supplierId } }))
    )
      throw unknownReference('planId');
    if (
      input.quotaGroupId &&
      !(await db.supplyQuotaGroup.findFirst({ where: { id: input.quotaGroupId, agreementId } }))
    )
      throw unknownReference('quotaGroupId');
    await this.work.assertWorkspaces('dedicatedWorkspaceId', [input.dedicatedWorkspaceId]);
  }
}

function assertAllowed(row: Row, action: string): void {
  const entry = accountActions(factsOf(row)).find((item) => item.action === action);
  if (!entry) throw new Error(`unknown account action ${action}`);
  if (!entry.allowed) throw refused(action, entry.disabledReason as ReasonCode);
}

function factsOf(row: Row): AccountFacts {
  return {
    state: row.state,
    routingEnabled: row.routingEnabled,
    hasCredential: row.credentialId !== null,
    hasCurrentTerm: row.terms.length > 0,
    agreementStatus: row.agreement.status,
    supplyType: row.supplyType,
    capacitySharing: row.agreement.capacitySharing,
    dedicatedWorkspaceId: row.dedicatedWorkspaceId,
  };
}

function columns(input: UpdateSupplyAccount) {
  const { accountEmail, supportedModelIds, renewalDate, ...rest } = input;
  return defined({
    ...rest,
    maskedEmail: accountEmail ? maskEmail(accountEmail) : accountEmail,
    modelsRestricted: supportedModelIds === undefined ? undefined : supportedModelIds !== null,
    supportedModelIds: supportedModelIds === null ? [] : supportedModelIds,
    renewalDate: renewalDate ? new Date(renewalDate) : renewalDate,
  });
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** For the audit entry: the address itself is stored nowhere. */
function withoutEmail<T extends { accountEmail?: string | null | undefined }>(input: T): T {
  return input.accountEmail ? { ...input, accountEmail: maskEmail(input.accountEmail) } : input;
}

function afterName(cursor: string | undefined): Prisma.SupplyAccountWhereInput {
  if (cursor === undefined) return {};
  let position: unknown;
  try {
    position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    position = null;
  }
  const [name, id] = Array.isArray(position) ? (position as unknown[]) : [];
  if (typeof name !== 'string' || typeof id !== 'string')
    throw AppError.badRequest('VALIDATION_ERROR', 'Invalid cursor');
  return { OR: [{ displayName: { gt: name } }, { displayName: name, id: { gt: id } }] };
}

function toDto(row: Row): SupplyAccountDto {
  const [term] = row.terms;
  return {
    id: row.id,
    displayName: row.displayName,
    supplierId: row.supplierId,
    supplierName: row.supplier.name,
    agreementId: row.agreementId,
    agreementName: row.agreement.name,
    agreementStatus: row.agreement.status,
    planId: row.planId,
    planName: row.plan?.name ?? null,
    providerId: row.providerId,
    supplyType: row.supplyType as SupplyAccountDto['supplyType'],
    credentialId: row.credentialId,
    supplierAccountReference: row.supplierAccountReference,
    maskedEmail: row.maskedEmail,
    state: row.state,
    stateChangedAt: row.stateChangedAt.toISOString(),
    routingEnabled: row.routingEnabled,
    dedicatedWorkspaceId: row.dedicatedWorkspaceId,
    quotaGroupId: row.quotaGroupId,
    maxConcurrency: row.maxConcurrency,
    supportedModelIds: row.modelsRestricted ? row.supportedModelIds : null,
    modalities: row.modalities,
    autoRenewal: row.autoRenewal,
    renewalDate: row.renewalDate?.toISOString().slice(0, 10) ?? null,
    poolIds: row.memberships.map((member) => member.poolId),
    currentTerm: term
      ? { id: term.id, startsAt: term.startsAt.toISOString(), endsAt: term.endsAt.toISOString() }
      : null,
    activatedAt: iso(row.activatedAt),
    lastVerifiedAt: iso(row.lastVerifiedAt),
    lastVerificationOk: row.lastVerificationOk,
    lastQuotaSyncAt: iso(row.lastQuotaSyncAt),
    notes: row.notes,
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    allowedActions: accountActions(factsOf(row)),
  };
}
