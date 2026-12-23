import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupplierAgreementApprovalDto, SupplierAgreementDto } from '@muxai/contracts';
import { AgreementsService } from '../../../src/domains/supply/inventory/agreements.service.ts';
import {
  approval,
  approved,
  DAY,
  newAgreement,
  startInventory,
  type Inventory,
} from './harness.ts';

describe('supplier agreements', () => {
  let i: Inventory;
  beforeAll(async () => {
    i = await startInventory();
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const get = (id: string) => i.ok<SupplierAgreementDto>('GET', `/agreements/${id}`);

  it('starts as a draft that allows nothing', async () => {
    const supplier = await i.ok<{ id: string }>('POST', '/suppliers', {
      name: `S ${Date.now()}`,
      billingCurrency: 'JPY',
    });
    const agreement = await i.ok<SupplierAgreementDto>('POST', '/agreements', {
      supplierId: supplier.id,
      name: 'bare',
    });
    expect(agreement).toMatchObject({
      status: 'DRAFT',
      apiDistributionAllowed: false,
      studioUseAllowed: false,
      capacitySharing: 'NONE',
      customerScope: 'RESTRICTED',
      approval: null,
    });
  });

  it('is approved only after submission, with a document, an attestation and the version read', async () => {
    const { id, version } = await newAgreement(i);
    const early = await i.fails(409, 'POST', `/agreements/${id}/approve`, approval(version));
    expect(early.details?.reason).toEqual({
      code: 'AGREEMENT_STATUS',
      params: { status: 'DRAFT' },
    });
    await i.ok('POST', `/agreements/${id}/submit`);
    for (const missing of ['documentRef', 'attestation', 'version'])
      await i.fails(400, 'POST', `/agreements/${id}/approve`, {
        ...approval(version),
        [missing]: undefined,
      });
    await i.ok('PATCH', `/agreements/${id}`, { studioUseAllowed: true });
    const stale = await i.fails(409, 'POST', `/agreements/${id}/approve`, approval(version));
    expect(stale).toMatchObject({ code: 'AGREEMENT_CHANGED', details: { version: version + 1 } });

    const done = await i.ok<SupplierAgreementDto>(
      'POST',
      `/agreements/${id}/approve`,
      approval(version + 1),
    );
    expect(done.status).toBe('APPROVED');
    expect(done.approval).toMatchObject({
      documentRef: 'DOC-2026-001',
      approvedByUserId: i.actor.userId,
      approvedByName: 'Test User',
      agreementVersion: version + 1,
    });
    const audit = await i.t.db.auditLogEntry.findFirst({
      where: { targetId: id, action: 'supply.agreement.status_changed' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(audit).toMatchObject({ actorType: 'USER', actorId: i.actor.userId });
    expect(audit?.metadata).toMatchObject({ to: 'APPROVED', documentRef: 'DOC-2026-001' });
  });

  it('cannot be edited while approved; suspension ends the approval and needs a new one', async () => {
    const { id, version } = await approved(i);
    const edit = await i.fails(409, 'PATCH', `/agreements/${id}`, { customerScope: 'ANY' });
    expect(edit.details?.reason?.code).toBe('AGREEMENT_STATUS');
    expect(await i.directory.agreement(id)).toMatchObject({
      status: 'APPROVED',
      documentRef: 'DOC-2026-001',
      approvedBy: i.actor.userId,
    });

    await i.ok('POST', `/agreements/${id}/suspend`, { reason: 'clause under review' });
    expect(await i.directory.agreement(id)).toMatchObject({
      status: 'SUSPENDED',
      documentRef: null,
      approvedBy: null,
      approvedAt: null,
    });
    await i.ok('POST', `/agreements/${id}/approve`, approval(version));
    const history = await i.ok<SupplierAgreementApprovalDto[]>(
      'GET',
      `/agreements/${id}/approvals`,
    );
    expect(history).toHaveLength(2);
    expect((await get(id)).approval?.id).toBe(history[0]?.id);
  });

  it('is final once terminated', async () => {
    const { id, version } = await approved(i);
    await i.ok('POST', `/agreements/${id}/terminate`, { reason: 'contract ended' });
    const { allowedActions } = await get(id);
    expect(allowedActions.map((a) => a.allowed)).toEqual(allowedActions.map(() => false));
    await i.fails(409, 'POST', `/agreements/${id}/approve`, approval(version));
    await i.fails(409, 'POST', `/agreements/${id}/suspend`, { reason: 'again' });
    await i.fails(409, 'POST', `/agreements/${id}/terminate`, { reason: 'again' });
  });

  it('needs a start and an unfinished period to be approved', async () => {
    for (const [dates, reason] of [
      [{ validFrom: null }, 'AGREEMENT_START_MISSING'],
      [{ validFrom: i.at(-3 * DAY), validTo: i.at(-DAY) }, 'AGREEMENT_PERIOD_ENDED'],
    ] as const) {
      const { id, version } = await newAgreement(i, dates);
      await i.ok('POST', `/agreements/${id}/submit`);
      const refusal = await i.fails(409, 'POST', `/agreements/${id}/approve`, approval(version));
      expect(refusal.details?.reason?.code).toBe(reason);
    }
    const { id } = await newAgreement(i);
    expect(
      (await i.fails(400, 'PATCH', `/agreements/${id}`, { validTo: i.at(-9 * DAY) })).code,
    ).toBe('INVALID_PERIOD');
  });

  it('expires by job when the period ends, and only then', async () => {
    const ending = await approved(i, { validTo: i.at(DAY) });
    const open = await approved(i, { validTo: null });
    const service = i.t.app.get(AgreementsService);
    try {
      await service.expireDue();
      expect((await get(ending.id)).status).toBe('APPROVED');
      i.t.clock.advance(DAY + 1000);
      await service.expireDue();
      const row = async (id: string) =>
        (await i.t.db.supplierAgreement.findUniqueOrThrow({ where: { id } })).status;
      expect(await row(ending.id)).toBe('EXPIRED');
      expect(await row(open.id)).toBe('APPROVED');
      const entry = await i.t.db.auditLogEntry.findFirst({
        where: { targetId: ending.id, actorType: 'SYSTEM' },
      });
      expect(entry?.metadata).toMatchObject({ to: 'EXPIRED' });
    } finally {
      i.t.clock.reset();
    }
  });

  it('lets one of two concurrent decisions win', async () => {
    const { id, version } = await newAgreement(i);
    await i.ok('POST', `/agreements/${id}/submit`);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        i.operator.request('POST', `/api/admin/supply/agreements/${id}/approve`, approval(version)),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await i.t.db.supplierAgreementApproval.count({ where: { agreementId: id } })).toBe(1);
  });

  it('is protected in the database as well', async () => {
    const { id } = await newAgreement(i);
    await expect(
      i.t.db.$executeRaw`UPDATE supplier_agreements SET status = 'APPROVED' WHERE id = ${id}`,
    ).rejects.toThrow(/approval_consistent/);
    await expect(
      i.t.db.$executeRaw`DELETE FROM supplier_agreements WHERE id = ${id}`,
    ).rejects.toThrow(/keeps its history/);
    const done = await approved(i);
    await expect(
      i.t.db
        .$executeRaw`UPDATE supplier_agreement_approvals SET document_ref = 'x' WHERE agreement_id = ${done.id}`,
    ).rejects.toThrow(/keeps its history/);
  });
});
