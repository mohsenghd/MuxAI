// Supplier agreements: the only place where an agreement changes status, dates or scope.
import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
import { AppError, formatNanoUsd, parseNanoUsd } from '@muxai/contracts';
import type {
  AgreementQuery,
  AgreementStatus,
  AgreementView,
  ApiPage,
  ApproveAgreement,
  CreateAgreement,
  Principal,
  RoutingStrategy,
  SupplierAgreementApprovalDto,
  SupplierAgreementDto,
  UpdateAgreement,
} from '@muxai/contracts';
import type { Prisma, SupplierAgreement, SupplierAgreementApproval } from '@muxai/database';
import { isInteractivePlanAddress, isPrivateAddress } from '@muxai/gateway';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { agreementActions, agreementRefusal, type AgreementAction } from './agreement-status.ts';
import { ConnectionLookup, serviceRefusal } from './connection-facts.ts';
import { lockProviders } from './provider-origin.ts';
import {
  defined,
  InventoryWork,
  iso,
  operatorId,
  refused,
  toDate,
  unknownReference,
  type Tx,
  type Work,
} from './support.ts';

const INCLUDE = {
  supplier: { select: { name: true } },
  currentApproval: true,
  _count: { select: { accounts: true } },
} as const;
type Row = Prisma.SupplierAgreementGetPayload<{ include: typeof INCLUDE }>;

@Injectable()
export class AgreementsService {
  constructor(
    private readonly work: InventoryWork,
    private readonly connections: ConnectionLookup,
  ) {}

  async list(query: AgreementQuery): Promise<ApiPage<SupplierAgreementDto>> {
    const rows = await this.work.db.supplierAgreement.findMany({
      where: {
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.search ? { name: { contains: query.search, mode: 'insensitive' } } : {}),
        ...afterCursor('createdAt', query.cursor),
      },
      include: INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(
      rows,
      query.limit,
      (row) => row.createdAt,
      (row) => this.toDto(row),
    );
  }

  async get(id: string): Promise<SupplierAgreementDto> {
    const row = await this.work.db.supplierAgreement.findUnique({
      where: { id },
      include: INCLUDE,
    });
    if (!row) throw AppError.notFound();
    return this.toDto(row);
  }

  async approvals(id: string): Promise<SupplierAgreementApprovalDto[]> {
    await this.get(id);
    const rows = await this.work.db.supplierAgreementApproval.findMany({
      where: { agreementId: id },
      orderBy: [{ approvedAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map(approvalDto);
  }

  async create(principal: Principal, input: CreateAgreement): Promise<SupplierAgreementDto> {
    if (!(await this.work.db.supplier.findUnique({ where: { id: input.supplierId } })))
      throw unknownReference('supplierId');
    await this.work.assertWorkspaces('permittedWorkspaceIds', input.permittedWorkspaceIds ?? []);
    assertCallable(input.approvedOrigins);
    const { supplierId, name, ...fields } = input;
    const data = { supplierId, name, ...columns(fields) };
    assertPeriod(data.validFrom ?? null, data.validTo ?? null);
    const id = await this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplierAgreement.create({ data });
      await note('supply.agreement.created', 'supplier_agreement', row.id, { changes: input });
      return row.id;
    });
    return this.get(id);
  }

  async update(
    principal: Principal,
    id: string,
    input: UpdateAgreement,
  ): Promise<SupplierAgreementDto> {
    assertCallable(input.approvedOrigins);
    await this.work.assertWorkspaces('permittedWorkspaceIds', input.permittedWorkspaceIds ?? []);
    return this.change(principal, id, 'edit', async ({ tx, note }, current) => {
      const data = columns(input);
      assertPeriod(
        data.validFrom === undefined ? current.validFrom : data.validFrom,
        data.validTo === undefined ? current.validTo : data.validTo,
      );
      await tx.supplierAgreement.update({
        where: { id },
        data: { ...data, version: { increment: 1 } },
      });
      await note('supply.agreement.updated', 'supplier_agreement', id, {
        fromVersion: current.version,
        changes: input,
      });
    });
  }

  submit(principal: Principal, id: string): Promise<SupplierAgreementDto> {
    return this.change(principal, id, 'submit', (work, current) =>
      this.setStatus(work, current, 'PENDING_VERIFICATION', {}),
    );
  }

  /** Needs a document, a named operator and an attestation; the terms read are recorded with it. */
  async approve(
    principal: Principal,
    id: string,
    input: ApproveAgreement,
  ): Promise<SupplierAgreementDto> {
    const approvedByUserId = operatorId(principal);
    const approvedByName = await this.work.userName(approvedByUserId);
    return this.change(principal, id, 'approve', async (work, current) => {
      if (current.version !== input.version)
        throw AppError.conflict('AGREEMENT_CHANGED', 'The agreement was edited meanwhile.', {
          version: current.version,
        });
      const approval = await work.tx.supplierAgreementApproval.create({
        data: {
          agreementId: id,
          agreementVersion: current.version,
          documentRef: input.documentRef,
          attestation: input.attestation,
          approvedByUserId,
          approvedByName,
          approvedAt: this.work.now(),
          terms: termsOf(current),
        },
      });
      await this.setStatus(
        work,
        current,
        'APPROVED',
        { approvalId: approval.id, documentRef: input.documentRef, version: current.version },
        { currentApprovalId: approval.id, documentRef: input.documentRef },
      );
      await this.stopUncovered(work, id);
    });
  }

  /**
   * The terms approved now may name other addresses, or no overflow any more: what they do not
   * cover is switched off with the approval. Agreement first, then providers, as everywhere.
   */
  private async stopUncovered({ tx, note }: Work, agreementId: string): Promise<void> {
    const rows = await tx.supplyConnection.findMany({
      where: { agreementId },
      select: { providerId: true },
    });
    if (rows.length === 0) return;
    const ids = rows.map((row) => row.providerId);
    await lockProviders(tx, ids);
    for (const connection of (await this.connections.of(tx, ids)).values()) {
      const refusal = connection.enabled ? serviceRefusal(connection) : null;
      if (!refusal) continue;
      await tx.gatewayProvider.update({ where: { id: connection.id }, data: { enabled: false } });
      await note('supply.connection.disabled', 'supply_connection', connection.id, {
        reason: refusal.code,
        agreementId,
      });
    }
  }

  /** The approval ends with the suspension: going back needs a new approval record. */
  suspend(principal: Principal, id: string, reason: string): Promise<SupplierAgreementDto> {
    return this.change(principal, id, 'suspend', (work, current) =>
      this.setStatus(work, current, 'SUSPENDED', { reason }, { currentApprovalId: null }),
    );
  }

  terminate(principal: Principal, id: string, reason: string): Promise<SupplierAgreementDto> {
    return this.change(principal, id, 'terminate', (work, current) =>
      this.setStatus(work, current, 'TERMINATED', { reason }, { currentApprovalId: null }),
    );
  }

  /** Job. Routing does not depend on it: the gate checks the dates on every attempt. */
  async expireDue(): Promise<number> {
    const now = this.work.now();
    const due = await this.work.db.supplierAgreement.findMany({
      where: { status: 'APPROVED', validTo: { lte: now } },
      select: { id: true },
    });
    let expired = 0;
    for (const { id } of due) {
      await this.work.run(null, async (work) => {
        const current = await lockAgreement(work.tx, id);
        if (current.status !== 'APPROVED' || !current.validTo || current.validTo > now) return;
        await this.setStatus(
          work,
          current,
          'EXPIRED',
          { validTo: current.validTo.toISOString() },
          { currentApprovalId: null },
        );
        expired += 1;
      });
    }
    return expired;
  }

  async view(id: string): Promise<AgreementView | null> {
    const row = await this.work.db.supplierAgreement.findUnique({
      where: { id },
      include: { currentApproval: true },
    });
    return row && agreementView(row);
  }

  private async change(
    principal: Principal,
    id: string,
    action: AgreementAction,
    apply: (work: Work, current: SupplierAgreement) => Promise<void>,
  ): Promise<SupplierAgreementDto> {
    await this.work.run(principal, async (work) => {
      const current = await lockAgreement(work.tx, id);
      const refusal = agreementRefusal(action, current, this.work.now());
      if (refusal) throw refused(action, refusal);
      await apply(work, current);
    });
    return this.get(id);
  }

  private async setStatus(
    { tx, note, publish }: Work,
    current: SupplierAgreement,
    to: AgreementStatus,
    metadata: Record<string, unknown>,
    data: Prisma.SupplierAgreementUncheckedUpdateInput = {},
  ): Promise<void> {
    await tx.supplierAgreement.update({
      where: { id: current.id },
      data: { ...data, status: to },
    });
    await note('supply.agreement.status_changed', 'supplier_agreement', current.id, {
      from: current.status,
      to,
      ...metadata,
    });
    publish({
      type: 'supply.agreement_status_changed',
      agreementId: current.id,
      from: current.status,
      to,
      occurredAt: this.work.now().toISOString(),
    });
  }

  private toDto(row: Row): SupplierAgreementDto {
    return {
      id: row.id,
      supplierId: row.supplierId,
      supplierName: row.supplier.name,
      name: row.name,
      status: row.status,
      version: row.version,
      validFrom: iso(row.validFrom),
      validTo: iso(row.validTo),
      apiDistributionAllowed: row.apiDistributionAllowed,
      studioUseAllowed: row.studioUseAllowed,
      capacitySharing: row.capacitySharing,
      customerScope: row.customerScope,
      permittedSegments: row.permittedSegments,
      permittedWorkspaceIds: row.permittedWorkspaceIds,
      dataRequirements: row.dataRequirements,
      authorizedUseCases: row.authorizedUseCases,
      permittedRoutingStrategies: row.permittedRoutingStrategies,
      geographicAvailability: row.geographicAvailability,
      documentRef: row.documentRef,
      notes: row.notes,
      productReference: row.productReference,
      approvedOrigins: row.approvedOrigins,
      exclusiveUse: row.exclusiveUse,
      overflowCap: row.overflowCap === null ? null : formatNanoUsd(row.overflowCap),
      approval: row.currentApproval && approvalDto(row.currentApproval),
      accountCount: row._count.accounts,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      allowedActions: agreementActions(row, this.work.now()),
    };
  }
}

async function lockAgreement(tx: Tx, id: string): Promise<SupplierAgreement> {
  await tx.$queryRaw`SELECT id FROM supplier_agreements WHERE id = ${id} FOR UPDATE`;
  const row = await tx.supplierAgreement.findUnique({ where: { id } });
  if (!row) throw AppError.notFound();
  return row;
}

function columns({ validFrom, validTo, overflowCap, ...rest }: UpdateAgreement) {
  return defined({
    ...rest,
    validFrom: toDate(validFrom),
    validTo: toDate(validTo),
    overflowCap: typeof overflowCap === 'string' ? parseNanoUsd(overflowCap) : overflowCap,
  });
}

function assertPeriod(from: Date | null, to: Date | null): void {
  if (from && to && to <= from)
    throw AppError.badRequest('INVALID_PERIOD', 'validTo must be after validFrom.', {
      field: 'validTo',
    });
}

function termsOf(row: SupplierAgreement): Prisma.InputJsonObject {
  return {
    validFrom: iso(row.validFrom),
    validTo: iso(row.validTo),
    apiDistributionAllowed: row.apiDistributionAllowed,
    studioUseAllowed: row.studioUseAllowed,
    capacitySharing: row.capacitySharing,
    customerScope: row.customerScope,
    permittedSegments: row.permittedSegments,
    permittedWorkspaceIds: row.permittedWorkspaceIds,
    dataRequirements: row.dataRequirements,
    authorizedUseCases: row.authorizedUseCases,
    permittedRoutingStrategies: row.permittedRoutingStrategies,
    geographicAvailability: row.geographicAvailability,
    productReference: row.productReference,
    approvedOrigins: row.approvedOrigins,
    exclusiveUse: row.exclusiveUse,
    overflowCap: row.overflowCap === null ? null : formatNanoUsd(row.overflowCap),
  };
}

/** Names that never leave this computer or its network, the key service of a cloud among them. */
const INSIDE = /(^|\.)(localhost|local|internal)$/;

/**
 * A seller is not on this computer, in its network or at the key service of a cloud machine. `URL`
 * has turned every spelling of an IPv4 address into the ordinary one. No name is looked up: what
 * a name leads to is checked with every call. A host that only serves plans for people is no
 * backend either; one that a seller shares between both is told apart by its path, at the call.
 */
function assertCallable(origins: readonly string[] | undefined): void {
  for (const origin of origins ?? []) {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (INSIDE.test(host) || (isIP(host) !== 0 && isPrivateAddress(host)))
      throw AppError.badRequest(
        'ADDRESS_NOT_ALLOWED',
        'An address of this computer, a private network or a cloud key service is no seller.',
        { field: 'approvedOrigins' },
      );
    if (isInteractivePlanAddress(origin))
      throw AppError.badRequest(
        'ADDRESS_NOT_ALLOWED',
        'This address belongs to a plan that its seller limits to interactive use.',
        { field: 'approvedOrigins' },
      );
  }
}

function approvalDto(row: SupplierAgreementApproval): SupplierAgreementApprovalDto {
  return {
    id: row.id,
    agreementVersion: row.agreementVersion,
    documentRef: row.documentRef,
    attestation: row.attestation,
    approvedByUserId: row.approvedByUserId,
    approvedByName: row.approvedByName,
    approvedAt: row.approvedAt.toISOString(),
  };
}

/** The approval fields come from the approval in force only, never from the draft's own notes. */
export function agreementView(
  row: SupplierAgreement & { currentApproval: SupplierAgreementApproval | null },
): AgreementView {
  return {
    id: row.id,
    supplierId: row.supplierId,
    status: row.status,
    validFrom: iso(row.validFrom),
    validTo: iso(row.validTo),
    apiDistributionAllowed: row.apiDistributionAllowed,
    studioUseAllowed: row.studioUseAllowed,
    capacitySharing: row.capacitySharing,
    customerScope: row.customerScope,
    permittedSegments: row.permittedSegments,
    permittedWorkspaceIds: row.permittedWorkspaceIds,
    dataRequirements: row.dataRequirements,
    permittedRoutingStrategies:
      row.permittedRoutingStrategies.length > 0
        ? (row.permittedRoutingStrategies as RoutingStrategy[])
        : null,
    documentRef: row.currentApproval?.documentRef ?? null,
    approvedBy: row.currentApproval?.approvedByUserId ?? null,
    approvedAt: iso(row.currentApproval?.approvedAt ?? null),
    productReference: row.productReference,
    approvedOrigins: row.approvedOrigins,
    exclusiveUse: row.exclusiveUse,
    overflowCap: row.overflowCap,
  };
}
