// H3 on the supply routes: what needs a recent proof of the second factor, once there is one.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  RecoveryCodesDto,
  SecondFactorEnrolmentDto,
  SupplyAccountDto,
  SupplyBulkResultDto,
  SupplyImportResultDto,
} from '@muxai/contracts';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import {
  activeAccount,
  apiKey,
  approval,
  approved,
  BASE,
  DAY,
  newAccount,
  newAgreement,
  startInventory,
  term,
  type Inventory,
} from './harness.ts';

let i: Inventory;
const move = (to: string) => ({ to, reason: 'decided by the operator' });
const renewal = (from: number, to: number) => ({
  ...term(i, from * DAY, to * DAY),
  reference: `INV-${from}`,
});
beforeAll(async () => {
  i = await startInventory();
});
afterAll(async () => {
  await i.t.app.close();
});

it('approval, credentials, purchases and enabling need it; switching off never does', async () => {
  const agreement = await approved(i);
  const [account, other, bare] = [
    await activeAccount(i, agreement.id),
    await activeAccount(i, agreement.id),
    await newAccount(i, agreement.id),
  ];
  await i.ok('POST', `/accounts/${other.id}/routing`, { enabled: true });
  // Without a factor a purchase needs no proof.
  await i.ok('POST', `/accounts/${other.id}/renewals`, renewal(29, 59));
  const importOf = (label: string, dryRun: boolean) => {
    const { startsAt, endsAt, purchasedAt } = term(i);
    const columns = {
      displayName: label,
      agreementId: agreement.id,
      providerId: 'provider-x',
      supplyType: 'SUBSCRIPTION_CAPACITY',
      supplierAccountReference: label,
      termStartsAt: startsAt,
      termEndsAt: endsAt,
      purchasedAt,
      currency: 'USD',
      price: '20',
    };
    const csv = `${Object.keys(columns).join()}\n${Object.values(columns).join()}\n`;
    return ['POST', '/accounts/import', { csv, dryRun }] as const;
  };
  const stored = async () => ({
    accounts: await i.t.db.supplyAccount.count(),
    terms: await i.t.db.supplyTerm.count(),
    notes: await i.t.db.auditLogEntry.count({ where: { action: { startsWith: 'supply.' } } }),
  });
  const imported = { created: 1, unchanged: 0, failed: 0 };
  expect(await i.ok<SupplyImportResultDto>(...importOf('before', false))).toMatchObject(imported);
  const waiting = await newAgreement(i);
  await i.ok('POST', `/agreements/${waiting.id}/submit`);

  const own = async <T>(path: string, body: object) => {
    const res = await i.operator.request('POST', `/api/me/second-factor/${path}`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: T }>().data;
  };
  const { otpauthUrl } = await own<SecondFactorEnrolmentDto>('enrolment', {
    password: i.actor.password,
  });
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...(new URL(otpauthUrl).searchParams.get('secret') ?? '')]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const code = () => ({ code: totpCode(secret, totpStep(i.t.clock.now())) });
  const { recoveryCodes } = await own<RecoveryCodesDto>('confirm', code());
  expect(recoveryCodes.length).toBeGreaterThan(0);
  i.t.clock.advance(PROOF_TTL_MS + 1000);

  const approve = ['POST', `/agreements/${waiting.id}/approve`, approval(waiting.version)] as const;
  const enable = ['POST', `/accounts/${account.id}/routing`, { enabled: true }] as const;
  const bulk = (action: string) =>
    ['POST', '/accounts/bulk', { action, accountIds: [account.id] }] as const;
  const activate = ['POST', `/accounts/${other.id}/transition`, move('ACTIVE')] as const;
  const activateAll = [
    'POST',
    '/accounts/bulk',
    { action: 'transition', accountIds: [other.id], ...move('ACTIVE') },
  ] as const;
  // Routing stays enabled: what follows would put the account back into use.
  await i.ok('POST', `/accounts/${other.id}/transition`, move('SUSPENDED'));
  const guarded = [
    activate,
    activateAll,
    approve,
    enable,
    ['PUT', `/accounts/${bare.id}/credential`, apiKey()] as const,
    [
      'POST',
      `/accounts/${bare.id}/credential/link`,
      { credentialId: account.credentialId },
    ] as const,
    ['POST', `/accounts/${bare.id}/terms`, term(i)] as const,
    ['POST', `/accounts/${other.id}/renewals`, renewal(59, 89)] as const,
    bulk('enable_routing'),
    importOf('guarded', false),
    // A body that does not say it is a dry run counts as an import.
    ['POST', '/accounts/import', { csv: 'x' }] as const,
  ];
  const before = await stored();
  const recorded = i.others.expenses.length;
  for (const [method, path, body] of guarded)
    expect((await i.fails(403, method, path, body)).code, path).toBe('SECOND_FACTOR_STEP_UP');
  expect(i.others.expenses.length).toBe(recorded);
  expect(await stored()).toEqual(before);
  expect(await i.ok<SupplyImportResultDto>(...importOf('guarded', true))).toMatchObject({
    dryRun: true,
    ...imported,
  });
  expect(await stored()).toEqual(before);

  const stateOf = async () => (await i.ok<SupplyAccountDto>('GET', `/accounts/${other.id}`)).state;
  expect(await stateOf()).toBe('SUSPENDED');
  // Every other target needs none, one by one and in bulk.
  for (const to of ['READY', 'PENDING_VERIFICATION', 'DISABLED', 'SUSPENDED']) {
    await i.ok('POST', `/accounts/${other.id}/transition`, move(to));
    expect(await stateOf()).toBe(to);
  }
  const disable = { action: 'transition', accountIds: [other.id], ...move('DISABLED') };
  expect(await i.ok('POST', '/accounts/bulk', disable)).toMatchObject({ succeeded: 1 });
  await i.ok('POST', `/accounts/${other.id}/transition`, move('SUSPENDED'));
  await i.ok('POST', `/accounts/${other.id}/routing`, { enabled: false });
  expect((await i.ok<SupplyBulkResultDto>(...bulk('disable_routing'))).rows[0]?.code).toBe(
    'ALREADY_DISABLED',
  );
  await i.ok('POST', `/agreements/${agreement.id}/suspend`, { reason: 'stop at once' });
  expect((await i.operator.request('GET', `${BASE}/accounts`)).statusCode).toBe(200);

  await own('verify', code());
  await i.ok(...approve);
  await i.ok(...activate);
  expect(await stateOf()).toBe('ACTIVE');
  await i.ok('POST', `/accounts/${other.id}/transition`, move('SUSPENDED'));
  expect(await i.ok(...activateAll)).toMatchObject({ succeeded: 1 });
  await i.ok('PUT', `/accounts/${bare.id}/credential`, apiKey());
  await i.ok('POST', `/accounts/${bare.id}/terms`, term(i));
  await i.ok('POST', `/accounts/${other.id}/renewals`, renewal(59, 89));
  // The dry run called the fake expense port once, inside the transaction it rolled back.
  expect(i.others.expenses.length).toBe(recorded + 3);
  expect(await i.ok<SupplyImportResultDto>(...importOf('guarded', false))).toMatchObject(imported);
  expect(i.others.expenses.length).toBe(recorded + 4);
  expect(await stored()).toMatchObject({
    accounts: before.accounts + 1,
    terms: before.terms + 3,
  });
  // The proof was accepted: what refuses now is the suspended agreement.
  expect((await i.fails(409, ...enable)).code).toBe('SUPPLY_ACTION_REFUSED');
});
