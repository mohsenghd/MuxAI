// H3 on the supply routes where operators must have a second factor and this one has none.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  SecondFactorEnrolmentDto,
  SupplierAgreementDto,
  SupplyAccountDto,
} from '@muxai/contracts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import { decode32 } from '../../identity/helpers.ts';
import { fingerprint } from '../adversarial/second-factor.ts';
import {
  activeAccount,
  apiKey,
  approval,
  approved,
  BASE,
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

it('refuses what puts supplier capacity into service; stopping it works at once', async () => {
  const agreement = await approved(i);
  const account = await activeAccount(i, agreement.id);
  const path = `/accounts/${account.id}`;
  await i.ok('POST', `${path}/routing`, { enabled: true });
  const waiting = await newAgreement(i);
  await i.ok('POST', `/agreements/${waiting.id}/submit`);
  const statusOf = async () =>
    (await i.ok<SupplierAgreementDto>('GET', `/agreements/${waiting.id}`)).status;
  const submitted = await statusOf();
  // The services read this very object: from here on operators must have a second factor.
  i.t.env.OPERATOR_SECOND_FACTOR = 'required';

  const approve = ['POST', `/agreements/${waiting.id}/approve`, approval(waiting.version)] as const;
  const enable = ['POST', `${path}/routing`, { enabled: true }] as const;
  const csv = 'displayName\nnothing\n';
  const refusals = async () => {
    const before = await fingerprint(i.t);
    for (const [method, url, body] of [
      approve,
      enable,
      ['POST', `${path}/transition`, { to: 'ACTIVE', reason: 'back into use' }],
      ['PUT', `${path}/credential`, apiKey()],
      ['POST', '/accounts/bulk', { action: 'enable_routing', accountIds: [account.id] }],
      ['POST', '/accounts/import', { csv, dryRun: false }],
      ['POST', '/accounts/import', { csv }],
    ] as const)
      expect((await i.fails(403, method, url, body)).code, url).toBe(
        'SECOND_FACTOR_ENROLMENT_REQUIRED',
      );
    expect(await fingerprint(i.t)).toEqual(before);
  };
  await refusals();
  expect(await statusOf()).toBe(submitted);

  // The guard lets a dry run through; what is wrong with the file is told by the import itself.
  const dryRun = await i.operator.request('POST', `${BASE}/accounts/import`, { csv, dryRun: true });
  expect(dryRun.statusCode).not.toBe(403);
  await i.ok('POST', `${path}/routing`, { enabled: false });
  await i.ok('POST', `${path}/transition`, { to: 'SUSPENDED', reason: 'stop at once' });
  const stopped = await i.ok<SupplyAccountDto>('GET', path);
  expect([stopped.routingEnabled, stopped.state]).toEqual([false, 'SUSPENDED']);
  await refusals();

  const own = async <T>(step: string, body: object) => {
    const res = await i.operator.request('POST', `/api/me/second-factor/${step}`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: T }>().data;
  };
  const { password } = i.actor;
  const { secret } = await own<SecondFactorEnrolmentDto>('enrolment', { password });
  await own('confirm', { code: totpCode(decode32(secret), totpStep(i.t.clock.now())) });
  await i.ok(...approve);
  await i.ok('POST', `${path}/transition`, { to: 'ACTIVE', reason: 'back into use' });
  await i.ok(...enable);
});
