// H3 on the supply routes: what needs a recent proof of the second factor, once there is one.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  RecoveryCodesDto,
  SecondFactorEnrolmentDto,
  SupplyBulkResultDto,
} from '@muxai/contracts';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import {
  activeAccount,
  apiKey,
  approval,
  approved,
  BASE,
  newAccount,
  newAgreement,
  startInventory,
  type Inventory,
} from './harness.ts';

let i: Inventory;
beforeAll(async () => {
  i = await startInventory();
});
afterAll(async () => {
  await i.t.app.close();
});

it('approval, credentials and enabling need it; switching off never does', async () => {
  const agreement = await approved(i);
  const [account, other, bare] = [
    await activeAccount(i, agreement.id),
    await activeAccount(i, agreement.id),
    await newAccount(i, agreement.id),
  ];
  await i.ok('POST', `/accounts/${other.id}/routing`, { enabled: true });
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
  const guarded = [
    approve,
    enable,
    ['PUT', `/accounts/${bare.id}/credential`, apiKey()] as const,
    [
      'POST',
      `/accounts/${bare.id}/credential/link`,
      { credentialId: account.credentialId },
    ] as const,
    bulk('enable_routing'),
  ];
  for (const [method, path, body] of guarded)
    expect((await i.fails(403, method, path, body)).code, path).toBe('SECOND_FACTOR_STEP_UP');

  await i.ok('POST', `/accounts/${other.id}/routing`, { enabled: false });
  expect((await i.ok<SupplyBulkResultDto>(...bulk('disable_routing'))).rows[0]?.code).toBe(
    'ALREADY_DISABLED',
  );
  await i.ok('POST', `/agreements/${agreement.id}/suspend`, { reason: 'stop at once' });
  expect((await i.operator.request('GET', `${BASE}/accounts`)).statusCode).toBe(200);

  await own('verify', code());
  await i.ok(...approve);
  await i.ok('PUT', `/accounts/${bare.id}/credential`, apiKey());
  // The proof was accepted: what refuses now is the suspended agreement.
  expect((await i.fails(409, ...enable)).code).toBe('SUPPLY_ACTION_REFUSED');
});
