import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPPLY_ACCOUNT_STATES,
  type ApiPage,
  type SupplyAccountDto,
  type SupplyAccountEventDto,
  type SupplyPoolDto,
  type SupplyTermDto,
  type SupplyVerificationDto,
} from '@muxai/contracts';
import { transitionRefusal } from '../../../src/domains/supply/inventory/account-lifecycle.ts';
import { ExpiryService } from '../../../src/domains/supply/inventory/expiry.service.ts';
import { createUser, createWorkspaceWith } from '../../identity/helpers.ts';
import {
  activeAccount,
  apiKey,
  approved,
  archiveLeftovers,
  BASE,
  DAY,
  newAccount,
  newAgreement,
  startInventory,
  term,
  unique,
  type Inventory,
} from './harness.ts';

describe('supply accounts', () => {
  let i: Inventory;
  let agreementId: string;
  beforeAll(async () => {
    i = await startInventory();
    await archiveLeftovers(i);
    agreementId = (await approved(i)).id;
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const get = (id: string) => i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
  const move = (id: string, to: string) =>
    i.ok<SupplyAccountDto>('POST', `/accounts/${id}/transition`, { to, reason: 'test move' });

  it('goes from setup to active, with an event and an audit entry for every step', async () => {
    const account = await activeAccount(i, agreementId);
    expect(account).toMatchObject({
      state: 'ACTIVE',
      routingEnabled: false,
      lastVerificationOk: true,
    });
    expect(account.activatedAt).not.toBeNull();
    const events = await i.ok<SupplyAccountEventDto[]>('GET', `/accounts/${account.id}/events`);
    expect(events.map((e) => e.toState).reverse()).toEqual([
      'PENDING_SETUP',
      'PENDING_VERIFICATION',
      'READY',
      'ACTIVE',
    ]);
    expect(
      await i.t.db.auditLogEntry.count({
        where: { targetId: account.id, action: 'supply.account.state_changed' },
      }),
    ).toBe(3);
  });

  it('is not activated without a credential, a term or a passed check', async () => {
    const { id } = await newAccount(i, agreementId);
    const reason = async (to: string) =>
      (await i.fails(409, 'POST', `/accounts/${id}/transition`, { to, reason: 'try it' })).details
        ?.reason?.code;
    expect(await reason('ACTIVE')).toBe('TRANSITION_NOT_ALLOWED');
    await i.fails(409, 'POST', `/accounts/${id}/verify`);
    await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
    i.others.validation = { ok: false, detail: 'refused', failureClass: 'AUTHENTICATION' };
    const failed = await i.ok<SupplyVerificationDto>('POST', `/accounts/${id}/verify`);
    i.others.validation = { ok: true };
    expect(failed).toMatchObject({
      ok: false,
      failureClass: 'AUTHENTICATION',
      account: { state: 'PENDING_VERIFICATION', lastVerificationOk: false },
    });
    await i.ok('POST', `/accounts/${id}/verify`);
    expect(await reason('ACTIVE')).toBe('NO_CURRENT_TERM');
    for (const to of ['LIMITED', 'QUOTA_EXHAUSTED', 'EXPIRED', 'ARCHIVED'])
      expect(await reason(to)).toBe('TRANSITION_NOT_ALLOWED');
  });

  it('leaves SUSPENDED, DISABLED and ARCHIVED only as an operator decides', async () => {
    for (const to of SUPPLY_ACCOUNT_STATES) {
      if (to === 'SUSPENDED') continue;
      for (const kind of [
        'quota',
        'expiry',
        'health',
        'system',
        'verification',
        'enforcement',
      ] as const)
        expect(transitionRefusal('SUSPENDED', to, kind), `${kind} -> ${to}`).not.toBeNull();
      expect(transitionRefusal('ARCHIVED', to, 'operator')).not.toBeNull();
    }
    expect(transitionRefusal('DISABLED', 'READY', 'verification')).not.toBeNull();

    const { id } = await activeAccount(i, agreementId);
    const suspend = {
      kind: 'enforcement',
      actorUserId: null,
      reason: 'policy_restricted',
    } as const;
    expect(await i.directory.transition(id, 'SUSPENDED', suspend)).toEqual({
      changed: true,
      from: 'ACTIVE',
    });
    const reset = { kind: 'quota', actorUserId: null, reason: 'window_reset' } as const;
    await expect(i.directory.transition(id, 'ACTIVE', reset)).rejects.toMatchObject({
      details: { reason: { code: 'OPERATOR_REVIEW_REQUIRED' } },
    });
    expect(
      await i.directory.transition(id, 'ACTIVE', reset, { expectedFrom: ['AWAITING_RESET'] }),
    ).toEqual({ changed: false, from: 'SUSPENDED' });
    // A connection that works again is not a review.
    await i.ok('POST', `/accounts/${id}/verify`);
    expect((await get(id)).state).toBe('SUSPENDED');
    expect((await move(id, 'ACTIVE')).state).toBe('ACTIVE');
  });

  it('rolls a port transition back with the caller, and applies concurrent ones once', async () => {
    const { id } = await activeAccount(i, agreementId);
    const cause = { kind: 'quota', actorUserId: null, reason: 'exhausted' } as const;
    await expect(
      i.t.db.$transaction(async (tx) => {
        await i.directory.transition(id, 'QUOTA_EXHAUSTED', cause, { transaction: tx });
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect((await get(id)).state).toBe('ACTIVE');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        i.directory.transition(id, 'QUOTA_EXHAUSTED', cause, { expectedFrom: ['ACTIVE'] }),
      ),
    );
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    await expect(i.directory.transition(id, 'ARCHIVED', cause)).rejects.toThrow();
  });

  it('enables routing only with a credential, an approved agreement and the required dedication', async () => {
    const reason = async (id: string) =>
      (await i.fails(409, 'POST', `/accounts/${id}/routing`, { enabled: true })).details?.reason
        ?.code;
    const plain = await newAccount(i, agreementId);
    expect(await reason(plain.id)).toBe('CREDENTIAL_MISSING');

    const draft = await newAccount(i, (await newAgreement(i)).id);
    await i.ok('PUT', `/accounts/${draft.id}/credential`, apiKey());
    expect(await reason(draft.id)).toBe('AGREEMENT_NOT_APPROVED');

    const single = await activeAccount(i, (await approved(i, { capacitySharing: 'NONE' })).id);
    expect(await reason(single.id)).toBe('DEDICATED_WORKSPACE_REQUIRED');
    const workspaceId = await createWorkspaceWith(i.t, await createUser(i.t));
    await i.fails(400, 'PATCH', `/accounts/${single.id}`, { dedicatedWorkspaceId: 'nobody' });
    await i.ok('PATCH', `/accounts/${single.id}`, { dedicatedWorkspaceId: workspaceId });
    await i.ok('POST', `/accounts/${single.id}/routing`, { enabled: true });
    const undo = await i.fails(409, 'PATCH', `/accounts/${single.id}`, {
      dedicatedWorkspaceId: null,
    });
    expect(undo.details?.reason?.code).toBe('DEDICATED_WORKSPACE_REQUIRED');
  });

  it('stores the e-mail address only masked', async () => {
    const { id, maskedEmail } = await newAccount(i, agreementId, {
      accountEmail: 'very.private@example.test',
    });
    expect(maskedEmail).toBe('v***@example.test');
    await i.ok('PATCH', `/accounts/${id}`, { accountEmail: 'other.private@example.test' });
    const audit = await i.t.db.auditLogEntry.findMany({ where: { targetId: id } });
    expect(JSON.stringify(audit)).not.toMatch(/\.private/);
    expect(i.t.logs()).not.toMatch(/\.private/);
  });

  it('refuses unknown fields and references from another agreement or supplier', async () => {
    const { id } = await newAccount(i, agreementId);
    await i.fails(400, 'PATCH', `/accounts/${id}`, { password: 'hunter2-hunter2' });
    for (const supplyType of ['DIRECT_METERED', 'WHOLESALE_METERED', 'SELF_HOSTED', 'OTHER'])
      await i.fails(400, 'POST', '/accounts', {
        displayName: 'metered',
        agreementId,
        providerId: 'p',
        supplyType,
      });
    await i.fails(400, 'PATCH', `/accounts/${id}`, { supplyType: 'DIRECT_METERED' });
    const pasted = await i.fails(400, 'PATCH', `/accounts/${id}`, { notes: 'password: hunter2' });
    expect(pasted).toMatchObject({ code: 'SECRET_NOT_ALLOWED', details: { field: 'notes' } });
    const foreign = await i.ok<{ id: string }>('POST', '/quota-groups', {
      agreementId: (await newAgreement(i)).id,
      name: 'foreign',
    });
    const refusal = await i.fails(400, 'PATCH', `/accounts/${id}`, { quotaGroupId: foreign.id });
    expect(refusal).toMatchObject({
      code: 'UNKNOWN_REFERENCE',
      details: { field: 'quotaGroupId' },
    });
  });

  it('records a term with its expenses in one transaction, once and unchangeable', async () => {
    const { id } = await newAccount(i, agreementId);
    i.others.failExpenses = true;
    await i.fails(500, 'POST', `/accounts/${id}/terms`, term(i));
    i.others.failExpenses = false;
    expect(await i.ok<SupplyTermDto[]>('GET', `/accounts/${id}/terms`)).toEqual([]);

    const first = await i.ok<SupplyTermDto>('POST', `/accounts/${id}/terms`, term(i));
    expect(first).toMatchObject({ sequence: 1, price: '25.5', landedCost: '30.000000000' });
    const recorded = i.others.expenses.at(-1);
    expect(recorded?.lines.map((l) => [l.kind, l.originalAmount, l.idempotencyKey])).toEqual([
      ['PURCHASE', '25.50', `term:${first.id}:PURCHASE`],
      ['PROCUREMENT_TAX', '2.5', `term:${first.id}:PROCUREMENT_TAX`],
    ]);
    expect((await i.fails(409, 'POST', `/accounts/${id}/terms`, term(i))).code).toBe(
      'TERM_OVERLAP',
    );
    const renewal = { ...term(i), startsAt: first.endsAt, endsAt: i.at(60 * DAY) };
    await i.ok('POST', `/accounts/${id}/terms`, renewal);
    expect(i.others.expenses.at(-1)?.lines[0]?.kind).toBe('RENEWAL');
    await i.fails(400, 'POST', `/accounts/${id}/terms`, { ...renewal, rateToUsd: undefined });
    await i.fails(400, 'POST', `/accounts/${id}/terms`, { ...renewal, price: 25.5 });
    await expect(
      i.t.db.$executeRaw`UPDATE supply_terms SET price = 1 WHERE id = ${first.id}`,
    ).rejects.toThrow(/keeps its history/);
  });

  it('expires when the last term has ended, not in between', async () => {
    const { id } = await activeAccount(i, agreementId);
    const expiry = i.t.app.get(ExpiryService);
    const state = async () =>
      (await i.t.db.supplyAccount.findUniqueOrThrow({ where: { id } })).state;
    try {
      await expiry.run();
      expect(await state()).toBe('ACTIVE');
      i.t.clock.advance(29 * DAY + 1000);
      await expiry.run();
      expect(await state()).toBe('EXPIRED');
      expect(await i.directory.capacityScopes(id)).toMatchObject({ termEndsAt: null });
    } finally {
      i.t.clock.reset();
    }
  });

  it('archives without deleting anything, and not while capacity is held', async () => {
    const { id } = await activeAccount(i, agreementId);
    const pool = await i.ok<SupplyPoolDto>('POST', '/pools', { name: unique('Pool') });
    await i.ok('PUT', `/pools/${pool.id}/members/${id}`, {});
    await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
    i.others.held = 2;
    const held = await i.fails(409, 'POST', `/accounts/${id}/archive`, {
      reason: 'no longer used',
    });
    expect(held).toMatchObject({ code: 'CAPACITY_HELD', details: { held: 2 } });
    i.others.held = 0;
    const archived = await i.ok<SupplyAccountDto>('POST', `/accounts/${id}/archive`, {
      reason: 'no longer used',
    });
    expect(archived).toMatchObject({ state: 'ARCHIVED', routingEnabled: false });
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.allowedActions.some((a) => a.allowed)).toBe(false);

    expect(await i.ok<unknown[]>('GET', `/accounts/${id}/terms`)).toHaveLength(1);
    const events = await i.ok<SupplyAccountEventDto[]>('GET', `/accounts/${id}/events`);
    expect(events.map((e) => e.toState)).toContain('ARCHIVED');
    expect(await i.directory.accountSummaries([id])).toMatchObject([{ id, state: 'ARCHIVED' }]);
    await i.fails(409, 'POST', `/accounts/${id}/terms`, term(i, 40 * DAY, 50 * DAY));
    await i.fails(409, 'PUT', `/accounts/${id}/credential`, apiKey());
    await expect(i.t.db.$executeRaw`DELETE FROM supply_accounts WHERE id = ${id}`).rejects.toThrow(
      /keeps its history/,
    );
  });

  it('filters, searches and pages in both orders', async () => {
    const mine = (await approved(i)).id;
    const names = ['b', 'a', 'd', 'c', 'e'].map((n) => `${n} page`);
    for (const displayName of names) await newAccount(i, mine, { displayName });
    const walk = async (sort: string) => {
      const seen: string[] = [];
      for (let cursor: string | null = ''; cursor !== null;) {
        const query: string = `agreementId=${mine}&limit=2&sort=${sort}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const res = await i.operator.request('GET', `${BASE}/accounts?${query}`);
        const page = res.json<ApiPage<SupplyAccountDto>>();
        seen.push(...page.data.map((a) => a.displayName));
        cursor = page.nextCursor;
      }
      return seen;
    };
    expect(await walk('name')).toEqual([...names].sort());
    expect(await walk('newest')).toEqual([...names].reverse());
    const search = (query: string) =>
      i.ok<SupplyAccountDto[]>('GET', `/accounts?agreementId=${mine}&${query}`);
    expect(await search('search=D%20PAGE')).toHaveLength(1);
    expect(await search('state=ACTIVE')).toHaveLength(0);
    await i.fails(400, 'GET', '/accounts?sort=name&cursor=broken');
  });
});
