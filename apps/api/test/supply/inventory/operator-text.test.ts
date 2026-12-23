// D3: a key pasted into any text of an inventory form is refused and stored nowhere.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SupplyPoolDto, SupplyQuotaGroupDto } from '@muxai/contracts';
import {
  activeAccount,
  approval,
  approved,
  newAgreement,
  newSupplier,
  startInventory,
  term,
  unique,
  type Inventory,
} from './harness.ts';

let i: Inventory;
beforeAll(async () => {
  i = await startInventory();
});
afterAll(async () => {
  await i.t.app.close();
});

it('names the field, never repeats the text and leaves no trace', async () => {
  const supplier = await newSupplier(i);
  const agreement = await approved(i, {});
  const draft = await newAgreement(i);
  await i.ok('POST', `/agreements/${draft.id}/submit`);
  const account = await activeAccount(i, agreement.id);
  const pool = await i.ok<SupplyPoolDto>('POST', '/pools', { name: unique('P') });
  const group = await i.ok<SupplyQuotaGroupDto>('POST', '/quota-groups', {
    agreementId: agreement.id,
    name: unique('G'),
  });
  const key = `syn_${randomBytes(16).toString('hex')}`;
  const text = `use ${key} for it`;
  const reason = { reason: text };
  const bodies: ['POST' | 'PATCH' | 'PUT', string, object, string][] = [
    ['POST', '/suppliers', { name: text, billingCurrency: 'EUR' }, 'name'],
    ['PATCH', `/suppliers/${supplier.id}`, { notes: text }, 'notes'],
    ['PATCH', `/suppliers/${supplier.id}`, { contactReference: text }, 'contactReference'],
    [
      'POST',
      '/plans',
      { supplierId: supplier.id, name: text, billingCycle: 'MONTHLY', currency: 'EUR' },
      'name',
    ],
    ['PATCH', `/agreements/${draft.id}`, { notes: text }, 'notes'],
    [
      'POST',
      `/agreements/${draft.id}/approve`,
      { ...approval(draft.version), attestation: text },
      'attestation',
    ],
    [
      'POST',
      `/agreements/${draft.id}/approve`,
      { ...approval(draft.version), documentRef: text },
      'documentRef',
    ],
    ['POST', `/agreements/${agreement.id}/suspend`, reason, 'reason'],
    ['POST', `/agreements/${agreement.id}/terminate`, reason, 'reason'],
    ['PATCH', `/accounts/${account.id}`, { displayName: text }, 'displayName'],
    ['POST', `/accounts/${account.id}/transition`, { to: 'SUSPENDED', ...reason }, 'reason'],
    ['POST', `/accounts/${account.id}/archive`, reason, 'reason'],
    [
      'POST',
      '/accounts/bulk',
      { action: 'archive', accountIds: [account.id], ...reason },
      'reason',
    ],
    ['POST', `/accounts/${account.id}/terms`, { ...term(i, 1, 2), note: text }, 'note'],
    [
      'POST',
      `/accounts/${account.id}/renewals`,
      { ...term(i, 1, 2), reference: text },
      'reference',
    ],
    ['POST', '/pools', { name: text }, 'name'],
    ['PATCH', `/pools/${pool.id}`, { description: text }, 'description'],
    ['PATCH', `/quota-groups/${group.id}`, { notes: text }, 'notes'],
  ];
  for (const [method, path, body, field] of bodies) {
    const error = await i.fails(400, method, path, body);
    expect([error.code, error.details?.field], `${method} ${path}`).toEqual([
      'SECRET_NOT_ALLOWED',
      field,
    ]);
    expect(JSON.stringify(error)).not.toContain(key);
  }
  const [{ found } = { found: 1n }] = await i.t.db.$queryRaw<{ found: bigint }[]>`
    SELECT count(*) AS found FROM audit_log a WHERE strpos(a::text, ${key}) > 0`;
  expect(found).toBe(0n);
  expect(i.t.logs()).not.toContain(key);
  // Ordinary words about secrets are no secret.
  await i.ok('PATCH', `/suppliers/${supplier.id}`, {
    notes: 'API keys are in the password manager; ask the finance team for the token.',
  });
});
