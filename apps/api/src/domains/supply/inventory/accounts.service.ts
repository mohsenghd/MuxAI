// Supply accounts: one purchased subscription or capacity allocation each. Archived, never deleted.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppError,
  SUPPLY_CAPACITY_PORT,
  SUPPLY_CONNECTION_PORT,
  SUPPLY_COST_PORT,
  formatNanoUsd,
  type ApiPage,
  type AttestationEvidence,
  type AvailabilityView,
  type CreateSupplyAccount,
  type PageQuery,
  type Principal,
  type ReasonCode,
  type SupplierBalanceReport,
  type SupplyAccountDto,
  type SupplyAccountEventDto,
  type SupplyAccountQuery,
  type SupplyCapacityPort,
  type SupplyConnectionPort,
  type SupplyCostPort,
  type SupplyFailureClass,
  type SupplyIdentityErrorCode,
  type SupplyQuotaRefreshDto,
  type SupplyVerificationDto,
  type TransitionAccount,
  type UpdateSupplyAccount,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { classifyByStatus } from '@muxai/gateway';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { redactText } from '../../../common/logging/redact.ts';
import { SUPPLY_BALANCE_PORT, type SupplyBalancePort } from '../economics/balance-port.ts';
import {
  accountActions,
  attestationRefusal,
  OPERATOR_TARGETS,
  operatorTransitionRefusal,
  referenceRefusal,
  routingRefusal,
  type AccountFacts,
} from './account-lifecycle.ts';
import {
  ConnectionLookup,
  isPending,
  renewalRefusal,
  serviceRefusal,
  type ConnectionFacts,
} from './connection-facts.ts';
import { isReference, normalizeReference } from './reference.ts';
import { checkStatus, isPass } from './connection-check.ts';
import { CredentialsService } from './credentials.service.ts';
import { IdentityService } from './identity.service.ts';
import { byOperator, LifecycleService, lockAccount } from './lifecycle.service.ts';
import { LimitsInForceService, lockGroupLinks } from './limits-in-force.service.ts';
import { OverageControlService } from './overage-control.service.ts';
import { lockProviders, originsOf } from './provider-origin.ts';
import { looksLikeSecret } from './secrets.ts';
import {
  defined,
  InventoryWork,
  isUniqueViolation,
  iso,
  operatorId,
  refused,
  requirePort,
  unknownReference,
  type Tx,
  type Work,
} from './support.ts';

const AGREEMENT = { name: true, status: true, capacitySharing: true } as const;
const currentTerm = (now: Date) =>
  ({
    where: { startsAt: { lte: now }, endsAt: { gt: now } },
    select: { id: true, startsAt: true, endsAt: true },
  }) as const;
const include = (now: Date) =>
  ({
    supplier: { select: { name: true } },
    agreement: { select: AGREEMENT },
    plan: { select: { name: true } },
    memberships: { select: { poolId: true }, orderBy: { poolId: 'asc' } },
    terms: currentTerm(now),
  }) as const satisfies Prisma.SupplyAccountInclude;
type Row = Prisma.SupplyAccountGetPayload<{ include: ReturnType<typeof include> }>;
/** What the rules decide on; the part of an account that is read inside a transaction. */
type RuleRow = Omit<Row, 'supplier' | 'plan' | 'memberships'> & {
  connection: ConnectionFacts | null;
};

@Injectable()
export class AccountsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly lifecycle: LifecycleService,
    private readonly credentials: CredentialsService,
    private readonly limits: LimitsInForceService,
    private readonly identity: IdentityService,
    private readonly connections: ConnectionLookup,
    private readonly overage: OverageControlService,
    @Optional() @Inject(SUPPLY_CAPACITY_PORT) private readonly capacity?: SupplyCapacityPort,
    @Optional() @Inject(SUPPLY_CONNECTION_PORT) private readonly connection?: SupplyConnectionPort,
    @Optional() @Inject(SUPPLY_COST_PORT) private readonly costs?: SupplyCostPort,
    @Optional() @Inject(SUPPLY_BALANCE_PORT) private readonly balances?: SupplyBalancePort,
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
    const extras = await this.extras(rows.slice(0, query.limit));
    const dto = (row: Row) => toDto(row, extras);
    if (!byName) return toPage(rows, query.limit, (row) => row.createdAt, dto);
    const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
    return {
      data: rows.slice(0, query.limit).map(dto),
      nextCursor: last
        ? Buffer.from(JSON.stringify([last.displayName, last.id])).toString('base64url')
        : null,
    };
  }

  async get(id: string): Promise<SupplyAccountDto> {
    const row = await this.find(id);
    return toDto(row, await this.extras([row]));
  }

  /** What other areas know about these accounts: one question each for the whole page. */
  private async extras(rows: Row[]): Promise<Extras> {
    const ids = rows.map((row) => row.providerId);
    const [costs, connections, balances, origins, quotaSyncs] = await Promise.all([
      this.termCosts(rows),
      this.connections.of(this.work.db, ids),
      this.balances?.latest(rows.map((row) => row.id)) ?? new Map<string, SupplierBalanceReport>(),
      originsOf(this.work.db, ids),
      this.quotaSyncs(rows.map((row) => row.id)),
    ]);
    return { costs, connections, balances, origins, quotaSyncs };
  }

  /**
   * The newest report or confirmation among the limits of each account. The synchronization job asks
   * one member of a shared limit, and its answer counts for the others, too.
   */
  private async quotaSyncs(ids: string[]): Promise<Map<string, Date>> {
    const views = (await this.capacity?.availability(ids)) ?? new Map<string, AvailabilityView>();
    const newest = new Map<string, Date>();
    for (const [id, { windows }] of views)
      for (const { lastSyncAt } of windows) {
        const at = later(newest.get(id) ?? null, lastSyncAt === null ? null : new Date(lastSyncAt));
        if (at) newest.set(id, at);
      }
    return newest;
  }

  /** `null` while the economics area is not there. */
  private async termCosts(rows: Row[]): Promise<Map<string, bigint> | null> {
    if (!this.costs) return null;
    const ids = rows.flatMap((row) => row.terms.map((term) => term.id));
    return ids.length === 0 ? new Map() : this.costs.termLandedCosts(ids);
  }

  async create(principal: Principal, input: CreateSupplyAccount): Promise<SupplyAccountDto> {
    await this.assertWorkspace(input);
    return this.get(
      await this.work.run(principal, (work) => this.createIn(work, principal, input)),
    );
  }

  /**
   * Inside the caller's transaction (import: account and term together), after `assertWorkspace`.
   * Returns the ID.
   */
  async createIn(
    { tx, note }: Work,
    principal: Principal,
    input: CreateSupplyAccount,
  ): Promise<string> {
    const { displayName, agreementId, providerId, supplyType, ...fields } = input;
    assertNoSecret(input);
    const agreement = await tx.supplierAgreement.findUnique({ where: { id: agreementId } });
    if (!agreement) throw unknownReference('agreementId');
    if (agreement.status === 'TERMINATED' || agreement.status === 'EXPIRED')
      throw refused('create', { code: 'AGREEMENT_STATUS', params: { status: agreement.status } });
    await assertReferences(tx, agreement.supplierId, agreementId, fields);
    // Against a change of the connection's mode, which is decided under the same lock.
    if (fields.autoRenewal) await lockProviders(tx, [providerId]);
    const connection = await this.connections.one(tx, providerId);
    assertSameAgreement('create', connection, agreementId);
    if (fields.autoRenewal) assertRenews(connection);
    if (isReference(fields.supplierAccountReference ?? null))
      await this.identity.claimReference(
        tx,
        { id: null, supplierId: agreement.supplierId, agreementId, providerId },
        fields.supplierAccountReference ?? '',
      );
    const now = this.work.now();
    const row = await uniqueReference(
      tx.supplyAccount.create({
        data: {
          displayName,
          agreementId,
          supplierId: agreement.supplierId,
          providerId,
          supplyType,
          stateChangedAt: now,
          ...columns(fields),
        },
      }),
    );
    await tx.supplyAccountEvent.create({
      data: {
        accountId: row.id,
        toState: 'PENDING_SETUP',
        causeKind: 'operator',
        actorUserId: operatorId(principal),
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
  }

  async update(
    principal: Principal,
    id: string,
    input: UpdateSupplyAccount,
  ): Promise<SupplyAccountDto> {
    assertNoSecret(input);
    const before = await this.find(id);
    await assertReferences(this.work.db, before.supplierId, before.agreementId, input);
    await this.assertWorkspace(input);
    return this.change(principal, id, 'edit', async (work, row) => {
      const { displayName, providerId, ...fields } = input;
      const { quotaGroupId } = fields;
      const regrouped = quotaGroupId !== undefined && quotaGroupId !== row.quotaGroupId;
      const moved = providerId !== undefined && providerId !== row.providerId;
      // A stored key must never be sent to a connection it was not entered for.
      if (moved && !['PENDING_SETUP', 'PENDING_VERIFICATION'].includes(row.state))
        throw AppError.conflict(
          'CONNECTION_IN_USE',
          'The connection can change only before the account is verified.',
        );
      // In the order of the locks, see `lockGroupLinks`.
      if (regrouped) await lockGroupLinks(work.tx, row.agreementId);
      const renews = fields.autoRenewal ?? row.autoRenewal;
      if (moved) {
        // Serialized with a change of either address, like storing a credential.
        await lockProviders(work.tx, [row.providerId, providerId]);
        const target = await this.connections.one(work.tx, providerId);
        assertSameAgreement('edit', target, row.agreementId);
        if (renews) assertRenews(target);
        if (isPending(target) && row.state !== 'PENDING_SETUP')
          throw refused('edit', { code: 'PENDING_TECHNICAL_ACCESS' });
        await this.credentials.detach(work.tx, row);
      } else if (fields.autoRenewal) {
        await lockProviders(work.tx, [row.providerId]);
        assertRenews(await this.connections.one(work.tx, row.providerId));
      }
      const { supplierAccountReference: reference } = fields;
      const former = row.supplierAccountReference;
      const next = reference === undefined ? former : reference;
      // Another connection may be one of another seller, with other accounts of this reference.
      if (isReference(next) && (moved || next !== former))
        await this.identity.claimReference(
          work.tx,
          { ...row, providerId: providerId ?? row.providerId },
          next,
          { regrouping: regrouped },
        );
      if (isReference(former) && normalizeReference(former) !== normalizeReference(next ?? ''))
        await this.identity.rememberReference(work.tx, id, former);
      if (regrouped) await this.limits.assertMayChangeGroup(work.tx, row, quotaGroupId);
      await uniqueReference(
        work.tx.supplyAccount.update({
          where: { id },
          data: { ...defined({ displayName, providerId }), ...columns(fields) },
        }),
      );
      const after = await this.findIn(work.tx, id);
      if (after.routingEnabled) {
        const refusal = routingRefusal(factsOf(after));
        // Only what this edit broke; a suspended agreement does not block other edits.
        if (refusal?.code === 'DEDICATED_WORKSPACE_REQUIRED') throw refused('edit', refusal);
        // A move to another connection has taken the routing away already.
        const nameless = reference === undefined ? null : referenceRefusal(factsOf(after));
        if (nameless) throw refused('edit', nameless);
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
      async ({ tx, note }, row) => {
        if (enabled) {
          const connection = await this.lockService(tx, 'enable_routing', row);
          await this.identity.assertSole(tx, id);
          await this.overage.assertControlled(tx, 'enable_routing', connection, [id]);
        }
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
    { to, reason, attestation }: TransitionAccount,
  ): Promise<SupplyAccountDto> {
    const action = `transition:${to}`;
    const target = OPERATOR_TARGETS.find((state) => state === to);
    // Measured states are set by the engine; archiving has its own endpoint and check.
    if (!target) throw refused(action, { code: 'TRANSITION_NOT_ALLOWED', params: { to } });
    return this.change(principal, id, null, async (work, row) => {
      const cause = byOperator(principal, reason);
      const refusal = attestation
        ? attestationRefusal(factsOf(row))
        : operatorTransitionRefusal(factsOf(row), target);
      if (refusal) throw refused(attestation ? 'attest' : action, refusal);
      if (attestation) {
        await work.tx.supplyAccount.update({
          where: { id },
          data: {
            attestedAt: this.work.now(),
            attestedByUserId: operatorId(principal),
            attestationEvidence: attestation.evidence,
            attestationReference: attestation.reference,
          },
        });
        await work.note('supply.account.attested', 'supply_account', id, {
          ...attestation,
          reason,
        });
        cause.metadata = { attestation };
      }
      if (target === 'ACTIVE') {
        const connection = await this.lockService(work.tx, action, row);
        await this.overage.assertControlled(work.tx, action, connection, [id]);
      }
      await this.lifecycle.apply(work, id, target, cause);
    });
  }

  archive(principal: Principal, id: string, reason: string): Promise<SupplyAccountDto> {
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    return this.change(principal, id, 'archive', async (work) => {
      const held = await capacity.heldCount(id, { transaction: work.tx });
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

  /** The connection as it is now, and it stays so until `tx` has ended. */
  private async lockService(
    tx: Tx,
    action: string,
    { providerId, connection }: RuleRow,
  ): Promise<ConnectionFacts | null> {
    if (!connection) return null;
    await lockProviders(tx, [providerId]);
    const now = await this.connections.one(tx, providerId);
    const refusal = serviceRefusal(now);
    if (refusal) throw refused(action, refusal);
    return now;
  }

  /** Connectivity only: a success never approves an agreement. */
  async verify(principal: Principal, id: string): Promise<SupplyVerificationDto> {
    const connection = requirePort(this.connection, 'SupplyConnectionPort');
    const before = await this.assertAction(id, 'verify');
    const stamp = await this.credentials.stamp(this.work.db, before.credentialId);
    const result = await connection.checkConnection(id);
    const detail = result.detail === undefined ? null : redactText(result.detail).slice(0, 500);
    const ok = isPass(result);
    const failureClass = result.failureClass ?? null;
    const account = await this.change(principal, id, 'verify', async (work, row) => {
      if (
        row.credentialId !== before.credentialId ||
        (await this.credentials.stamp(work.tx, row.credentialId)) !== stamp
      )
        throw AppError.conflict('CREDENTIAL_CHANGED', 'The credential was replaced meanwhile.');
      await work.tx.supplyAccount.update({
        where: { id },
        data: {
          lastVerifiedAt: this.work.now(),
          // Nothing was checked: neither a pass nor a failure.
          lastVerificationOk: result.status === 'VERIFICATION_PENDING' ? null : ok,
          lastCheckStatus: result.status,
          lastCheckDetail: detail,
          lastCheckFailureClass: failureClass,
        },
      });
      await work.note('supply.account.verified', 'supply_account', id, {
        ok,
        status: result.status,
        failureClass,
      });
      if (ok)
        await this.lifecycle.apply(
          work,
          id,
          'READY',
          { ...byOperator(principal, 'connection_verified'), kind: 'verification' },
          ['PENDING_VERIFICATION'],
        );
    });
    return { ok, status: result.status, failureClass, detail, account };
  }

  async refreshQuota(principal: Principal, id: string): Promise<SupplyQuotaRefreshDto> {
    const connection = requirePort(this.connection, 'SupplyConnectionPort');
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    await this.assertAction(id, 'refresh_quota');
    const report = await connection.fetchQuota(id).catch(async (error: unknown) => {
      await this.syncFailed(principal, id, error);
      throw error;
    });
    if (!report.supported) {
      const balance = await this.refreshBalance(principal, id, connection);
      const account = await this.get(id);
      return { supported: false, reason: report.reason, windows: 0, balance, account };
    }
    await capacity.recordSnapshot(id, report.value);
    const windows = report.value.windows.length;
    // The report is stored and counts from now on.
    await this.work.runAfter(principal, `the quota refresh of ${id}`, async ({ tx, note }) => {
      await tx.supplyAccount.update({
        where: { id },
        data: {
          lastQuotaSyncAt: this.work.now(),
          lastSyncErrorCode: null,
          lastSyncErrorAt: null,
        },
      });
      await note('supply.account.quota_refreshed', 'supply_account', id, { windows });
    });
    const balance = await this.refreshBalance(principal, id, connection);
    return { supported: true, reason: null, windows, balance, account: await this.get(id) };
  }

  /** Never throws: the quota report before it is stored already. */
  private async refreshBalance(
    principal: Principal,
    id: string,
    connection: SupplyConnectionPort,
  ): Promise<boolean> {
    if (!this.balances) return false;
    try {
      const report = await connection.fetchBalance(id);
      if (!report.supported) return false;
      await this.balances.record(id, report.value);
      return true;
    } catch (error) {
      await this.syncFailed(principal, id, error);
      return false;
    }
  }

  /** The class only: what the supplier answered is neither stored nor shown. */
  private syncFailed(principal: Principal, id: string, error: unknown): Promise<void> {
    const lastSyncErrorCode = classifyByStatus(error);
    return this.work.runAfter(principal, `the failed refresh of ${id}`, async ({ tx }) => {
      const lastSyncErrorAt = this.work.now();
      await tx.supplyAccount.update({
        where: { id },
        data: { lastSyncErrorCode, lastSyncErrorAt },
      });
    });
  }

  async events(id: string, page: PageQuery): Promise<ApiPage<SupplyAccountEventDto>> {
    await this.find(id);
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
    apply: (work: Work, row: RuleRow) => Promise<void>,
  ): Promise<SupplyAccountDto> {
    await this.work.run(principal, async (work) => {
      await lockAccount(work.tx, id);
      const row = await this.findIn(work.tx, id);
      if (action !== null) assertAllowed(row, action);
      await apply(work, row);
    });
    return this.get(id);
  }

  private async assertAction(id: string, action: string): Promise<Row> {
    const row = await this.find(id);
    const connection = await this.connections.one(this.work.db, row.providerId);
    assertAllowed({ ...row, connection }, action);
    return row;
  }

  /**
   * One query after the other: relations of an `include` are loaded in parallel, and a transaction
   * has a single connection.
   */
  private async findIn(tx: Tx, id: string): Promise<RuleRow> {
    const account = await tx.supplyAccount.findUnique({ where: { id } });
    if (!account) throw AppError.notFound();
    const agreement = await tx.supplierAgreement.findUniqueOrThrow({
      where: { id: account.agreementId },
      select: AGREEMENT,
    });
    const { where, select } = currentTerm(this.work.now());
    const terms = await tx.supplyTerm.findMany({ where: { accountId: id, ...where }, select });
    const connection = await this.connections.one(tx, account.providerId);
    return { ...account, agreement, terms, connection };
  }

  /**
   * findFirst on purpose: Prisma batches findUnique calls of one tick, and when their arguments
   * differ (here the time) it runs the batch in a transaction, with the parallel queries above.
   */
  private async find(id: string): Promise<Row> {
    const row = await this.work.db.supplyAccount.findFirst({
      where: { id },
      include: include(this.work.now()),
    });
    if (!row) throw AppError.notFound();
    return row;
  }

  /** Asks another area, so always outside a transaction. Workspaces are never removed. */
  assertWorkspace({
    dedicatedWorkspaceId,
  }: Pick<UpdateSupplyAccount, 'dedicatedWorkspaceId'>): Promise<void> {
    return this.work.assertWorkspaces('dedicatedWorkspaceId', [dedicatedWorkspaceId]);
  }
}

async function assertReferences(
  db: Pick<Tx, 'supplyPlan' | 'supplyQuotaGroup'>,
  supplierId: string,
  agreementId: string,
  { planId, quotaGroupId }: Pick<UpdateSupplyAccount, 'planId' | 'quotaGroupId'>,
): Promise<void> {
  if (planId && !(await db.supplyPlan.findFirst({ where: { id: planId, supplierId } })))
    throw unknownReference('planId');
  if (
    quotaGroupId &&
    !(await db.supplyQuotaGroup.findFirst({ where: { id: quotaGroupId, agreementId } }))
  )
    throw unknownReference('quotaGroupId');
}

function assertAllowed(row: RuleRow, action: string): void {
  const entry = accountActions(factsOf(row)).find((item) => item.action === action);
  if (!entry) throw new Error(`unknown account action ${action}`);
  if (!entry.allowed) throw refused(action, entry.disabledReason as ReasonCode);
}

function factsOf(row: RuleRow): AccountFacts {
  return {
    state: row.state,
    routingEnabled: row.routingEnabled,
    hasCredential: row.credentialId !== null,
    hasCurrentTerm: row.terms.length > 0,
    agreementStatus: row.agreement.status,
    supplyType: row.supplyType,
    capacitySharing: row.agreement.capacitySharing,
    dedicatedWorkspaceId: row.dedicatedWorkspaceId,
    hasReference: isReference(row.supplierAccountReference),
    connection: row.connection,
    verified: row.lastVerificationOk,
    attested: row.attestedAt !== null,
  };
}

/** A connection is one product under one agreement; its address may come from that agreement. */
function assertSameAgreement(
  action: string,
  connection: ConnectionFacts | null,
  agreementId: string,
): void {
  if (connection?.unrecorded) throw refused(action, { code: 'CONNECTION_NOT_RECORDED' });
  if (connection && connection.agreementId !== agreementId)
    throw AppError.conflict(
      'CONNECTION_OF_OTHER_AGREEMENT',
      'This connection belongs to another agreement.',
      { field: 'providerId' },
    );
}

function assertRenews(connection: ConnectionFacts | null): void {
  const refusal = renewalRefusal(connection);
  if (refusal)
    throw AppError.badRequest(refusal.code, 'A usage bundle is bought again, never renewed.', {
      field: 'autoRenewal',
    });
}

function columns(input: UpdateSupplyAccount) {
  const { accountEmail, supportedModelIds, renewalDate, warningDays, ...rest } = input;
  const { supplierAccountReference: reference } = rest;
  return defined({
    ...rest,
    // Nothing but invisible characters is no reference.
    supplierAccountReference: reference && !isReference(reference) ? null : reference,
    maskedEmail: accountEmail ? maskEmail(accountEmail) : accountEmail,
    modelsRestricted: supportedModelIds === undefined ? undefined : supportedModelIds !== null,
    supportedModelIds: supportedModelIds === null ? [] : supportedModelIds,
    renewalDate: renewalDate ? new Date(renewalDate) : renewalDate,
    ownWarningDays: warningDays === undefined ? undefined : warningDays !== null,
    warningDays: warningDays === null ? [] : warningDays,
  });
}

/** Free text is no place for a key or a login. */
function assertNoSecret(input: UpdateSupplyAccount): void {
  for (const field of ['displayName', 'supplierAccountReference', 'notes'] as const)
    if (input[field] && looksLikeSecret(input[field]))
      throw AppError.badRequest('SECRET_NOT_ALLOWED', 'This text looks like a secret.', { field });
}

async function uniqueReference<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isUniqueViolation(error))
      throw AppError.conflict(
        'REFERENCE_TAKEN' satisfies SupplyIdentityErrorCode,
        'The agreement already has an account with this reference.',
        { field: 'supplierAccountReference' },
      );
    throw error;
  }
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

interface Extras {
  costs: Map<string, bigint> | null;
  connections: Map<string, ConnectionFacts>;
  balances: Map<string, SupplierBalanceReport>;
  origins: Map<string, string>;
  quotaSyncs: Map<string, Date>;
}

function toDto(
  row: Row,
  { costs, connections, balances, origins, quotaSyncs }: Extras,
): SupplyAccountDto {
  const [term] = row.terms;
  const connection = connections.get(row.providerId) ?? null;
  const recorded = connection?.unrecorded ? null : connection;
  const balance = balances.get(row.id);
  // The column knows only what an operator has asked for, the capacity engine only current windows.
  const quotaSync = later(row.lastQuotaSyncAt, quotaSyncs.get(row.id) ?? null);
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
    providerOrigin: origins.get(row.providerId) ?? null,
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
    warningDays: row.ownWarningDays ? row.warningDays : null,
    poolIds: row.memberships.map((member) => member.poolId),
    currentTerm: term
      ? {
          id: term.id,
          startsAt: term.startsAt.toISOString(),
          endsAt: term.endsAt.toISOString(),
          currentLandedCost: costs && formatNanoUsd(costs.get(term.id) ?? 0n),
        }
      : null,
    activatedAt: iso(row.activatedAt),
    lastVerifiedAt: iso(row.lastVerifiedAt),
    lastVerificationOk: row.lastVerificationOk,
    lastQuotaSyncAt: iso(quotaSync),
    accessMethod: recorded?.accessMethod ?? 'PROGRAMMATIC_CREDENTIAL',
    commercialMode: recorded?.commercialMode ?? null,
    lastCheck: lastCheckOf(row),
    attestation:
      row.attestedAt && row.attestedByUserId && row.attestationReference
        ? {
            at: row.attestedAt.toISOString(),
            byUserId: row.attestedByUserId,
            evidence: row.attestationEvidence as AttestationEvidence,
            reference: row.attestationReference,
          }
        : null,
    lastSyncAt: iso(later(quotaSync, balance ? new Date(balance.reportedAt) : null)),
    lastError: lastErrorOf(row),
    balance: balance ?? null,
    notes: row.notes,
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    allowedActions: accountActions(factsOf({ ...row, connection })),
  };
}

type CheckColumns = Pick<
  Row,
  | 'lastVerifiedAt'
  | 'lastVerificationOk'
  | 'lastCheckStatus'
  | 'lastCheckDetail'
  | 'lastCheckFailureClass'
  | 'lastSyncErrorCode'
  | 'lastSyncErrorAt'
>;

function lastCheckOf(row: CheckColumns): SupplyAccountDto['lastCheck'] {
  if (!row.lastVerifiedAt) return null;
  return {
    ok: row.lastVerificationOk === true,
    status: checkStatus(row.lastCheckStatus, row.lastVerificationOk),
    detail: row.lastCheckDetail,
    failureClass: row.lastCheckFailureClass as SupplyFailureClass | null,
    checkedAt: row.lastVerifiedAt.toISOString(),
  };
}

function lastErrorOf(row: CheckColumns): SupplyAccountDto['lastError'] {
  const check = lastCheckOf(row);
  const failed =
    check && !check.ok && check.status !== 'VERIFICATION_PENDING' && row.lastVerifiedAt;
  if (row.lastSyncErrorCode && row.lastSyncErrorAt && !(failed && failed > row.lastSyncErrorAt))
    return {
      source: 'SYNC',
      code: row.lastSyncErrorCode,
      detail: null,
      at: row.lastSyncErrorAt.toISOString(),
    };
  return failed
    ? { source: 'CHECK', code: check.status, detail: check.detail, at: check.checkedAt }
    : null;
}

const later = (a: Date | null, b: Date | null): Date | null =>
  a && b ? (a > b ? a : b) : (a ?? b);
