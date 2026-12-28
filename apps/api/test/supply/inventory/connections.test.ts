// Phase 3: supplier profiles, connections under an agreement, pending technical access, the check,
// the activation rules and why an account serves nothing. No supplier is called: the port that would
// call one is replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AGREEMENT_STATUSES,
  COMMERCIAL_MODES,
  OVERAGE_BEHAVIOURS,
  type AccountOverageFacts,
} from '@muxai/contracts';
import type {
  ConnectionCheckResult,
  OverageControlGap,
  SupplierAgreementDto,
  SupplierProfile,
  SupplierProfileDto,
  SupplyAccountDto,
  SupplyQuotaRefreshDto,
  SupplyRenewalDto,
  SupplyTermDto,
  SupplyAccountServiceDto,
  SupplyCapacityPort,
  SupplyConnectionDto,
  SupplyVerificationDto,
} from '@muxai/contracts';
import { supplierProfiles } from '@muxai/gateway';
import { AccountsService } from '../../../src/domains/supply/inventory/accounts.service.ts';
import { ExpiryService } from '../../../src/domains/supply/inventory/expiry.service.ts';
import { underGate } from '../../../src/domains/supply/capacity/overage-gate.ts';
import {
  ConnectionLookup,
  needsOverageControl,
  type ConnectionFacts,
} from '../../../src/domains/supply/inventory/connection-facts.ts';
import { OverageControlService } from '../../../src/domains/supply/inventory/overage-control.service.ts';
import { createUser, login, type SessionClient } from '../../identity/helpers.ts';
import { FactoredOperator, fingerprint } from '../adversarial/second-factor.ts';
import {
  apiKey,
  approval,
  approved,
  BASE,
  DAY,
  newAccount,
  newAgreement,
  startInventory,
  term,
  unique,
  type Inventory,
} from './harness.ts';

const FIXTURE = { profileId: 'synthetic-contracted-bundle', profileVersion: 1 };
const NEGOTIATED = { profileId: 'test-negotiated-plan', profileVersion: 1 };
const ORIGIN = 'https://capacity.seller.example';
// Its own model: the others belong to the synthetic catalogue.
const MODEL = `synthetic-${randomUUID().slice(0, 8)}`;
const UPSTREAM = 'synthetic-bundle-chat';

const fixture = supplierProfiles('demo').find(({ id }) => id === FIXTURE.profileId)!;
/** What a contract with an independent seller looks like: no public address, no free call. */
const negotiated: SupplierProfile = {
  ...fixture,
  id: NEGOTIATED.profileId,
  channel: 'NEGOTIATED_CAPACITY',
  commercialModes: ['BUNDLE', 'FIXED', 'HYBRID'],
  overage: 'HARD_STOP',
  regions: [],
  models: [],
  connectionCheck: null,
  balance: null,
  quota: null,
  identity: null,
  reset: null,
  refusedKeyPrefixes: [
    {
      prefix: 'personal-',
      product: 'Personal plan',
      source: { url: 'https://seller.example/doc', checkedOn: '2026-12-24', covers: 'prefix' },
    },
  ],
  requires: ['A service key of the contract.'],
};

describe('supplier profiles and connections', () => {
  let i: Inventory;
  let check: ConnectionCheckResult['status'];
  let balance: () => Promise<unknown>;
  let gaps: Map<string, OverageControlGap[]>;
  let asked: string[][];
  /** Of the capacity engine; the tests answer for it unless they say otherwise. */
  let realGate: object;
  beforeAll(async () => {
    i = await startInventory();
    const lookup = i.t.app.get(ConnectionLookup);
    const known = lookup.profiles.bind(lookup);
    Object.assign(lookup, {
      profiles: () => [...known(), negotiated, { ...negotiated, version: 2, label: fixture.label }],
    });
    Object.assign(i.t.app.get(AccountsService), {
      connection: {
        checkConnection: () =>
          Promise.resolve({ ok: check === 'VERIFIED', status: check, checkedAt: i.at(0) }),
        fetchQuota: () => Promise.resolve({ supported: false, reason: 'no report' }),
        fetchBalance: () => balance(),
      },
    });
    const control = i.t.app.get(OverageControlService) as unknown as { capacity: object };
    realGate = control.capacity;
    Object.assign(control, {
      capacity: {
        overageControlGaps: (ids: string[]) => {
          asked.push(ids);
          return Promise.resolve(new Map(ids.map((id) => [id, gaps.get(id) ?? []])));
        },
      },
    });
    await i.t.db.aiModel.createMany({
      data: [
        { id: MODEL, displayName: 'Synthetic small', capabilities: {}, demo: true },
        { id: 'real-chat', displayName: 'Real chat', capabilities: {} },
        { id: 'real-image', displayName: 'Real image', capabilities: {}, kind: 'IMAGE' },
      ],
      skipDuplicates: true,
    });
  });
  beforeEach(() => {
    check = 'VERIFIED';
    balance = () => Promise.resolve({ supported: false, reason: 'no report' });
    gaps = new Map();
    asked = [];
    i.t.env.OPERATOR_SECOND_FACTOR = 'optional';
  });
  afterAll(async () => {
    await i.t.app.close();
  });

  const connect = (agreementId: string, extra: object = {}) =>
    i.ok<SupplyConnectionDto>('POST', '/connections', {
      name: unique('Connection'),
      agreementId,
      ...FIXTURE,
      commercialMode: 'BUNDLE',
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
      ...extra,
    });
  const refusesToConnect = async (agreementId: string, extra: object) =>
    i.fails(400, 'POST', '/connections', {
      name: unique('Connection'),
      agreementId,
      ...FIXTURE,
      commercialMode: 'BUNDLE',
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
      ...extra,
    });
  const map = (id: string, enabled = true, modelId = MODEL, upstreamModel = UPSTREAM) =>
    i.ok<SupplyConnectionDto>('PUT', `/connections/${id}/models`, {
      models: [{ modelId, upstreamModel, enabled }],
    });
  const read = (id: string) => i.ok<SupplyConnectionDto>('GET', `/connections/${id}`);
  const turn = (id: string, enabled: boolean) =>
    i.ok<SupplyConnectionDto>('POST', `/connections/${id}/enabled`, { enabled });
  const reason = async (method: 'POST' | 'PUT' | 'PATCH', path: string, body?: object) =>
    (await i.fails(409, method, path, body)).details?.reason;
  const service = (id: string) => i.ok<SupplyAccountServiceDto>('GET', `/accounts/${id}/service`);
  /** Everything up to READY. */
  const readyAccount = async (agreementId: string, providerId: string) => {
    const account = await newAccount(i, agreementId, {
      providerId,
      supplierAccountReference: unique('org'),
    });
    await i.ok('PUT', `/accounts/${account.id}/credential`, apiKey());
    await i.ok('POST', `/accounts/${account.id}/terms`, term(i));
    await i.ok('POST', `/accounts/${account.id}/verify`);
    return i.ok<SupplyAccountDto>('GET', `/accounts/${account.id}`);
  };
  const activate = { to: 'ACTIVE', reason: 'ready to serve' };
  const reapprove = async (
    { id }: Pick<SupplierAgreementDto, 'id'>,
    change: object,
  ): Promise<SupplierAgreementDto> => {
    await i.ok('POST', `/agreements/${id}/suspend`, { reason: 'terms change' });
    const { version } = await i.ok<SupplierAgreementDto>('PATCH', `/agreements/${id}`, change);
    return i.ok('POST', `/agreements/${id}/approve`, approval(version));
  };

  it('configures an independent seller through the built-in chat preset', async () => {
    const { id: agreementId } = await approved(i, { approvedOrigins: [ORIGIN] });
    const preset = { profileId: 'contracted-chat-v1', profileVersion: 1, commercialMode: 'FIXED' };
    const connection = await connect(agreementId, preset);
    expect(connection).toMatchObject({ address: ORIGIN, enabled: false });
    expect(await map(connection.id, true, 'real-chat', 'vendor-model-1')).toMatchObject({
      models: [{ modelId: 'real-chat', upstreamModel: 'vendor-model-1', enabled: true }],
    });
    expect(
      await refusesToConnect(agreementId, { ...preset, address: 'https://other.example' }),
    ).toMatchObject({ code: 'ADDRESS_NOT_ALLOWED' });
  });

  it('lists the profiles with what is missing, and no fixture in live mode', async () => {
    const list = () => i.ok<SupplierProfileDto[]>('GET', '/profiles');
    const profiles = await list();
    const byId = (id: string) => profiles.find((profile) => profile.id === id);
    expect(byId('zai-api-bundle')).toMatchObject({
      notConnectable: null,
      addressSource: 'PROFILE',
      missing: expect.arrayContaining(['NO_FREE_CONNECTION_CHECK', 'NO_SUPPLIER_HARD_STOP']),
    });
    const interactive = profiles.filter((p) => p.commercialUse === 'INTERACTIVE_ONLY');
    expect(interactive.length).toBeGreaterThan(0);
    for (const profile of interactive)
      expect(profile.notConnectable?.code).toBe('PROFILE_NOT_CONNECTABLE');
    const metered = profiles.filter((p) => p.modes.every(({ mode }) => mode === 'METERED'));
    for (const profile of metered.filter((p) => p.commercialUse !== 'INTERACTIVE_ONLY'))
      expect(profile.notConnectable?.code).toBe('METERED_BELONGS_TO_PROVIDERS');
    expect(byId(NEGOTIATED.profileId)).toMatchObject({
      version: 2,
      addressSource: 'AGREEMENT',
      missing: expect.arrayContaining(['NO_PUBLIC_ADDRESS', 'NO_MODEL_LIST', 'NO_RESET_RULE']),
    });
    expect(byId(FIXTURE.profileId)).toBeDefined();

    const agreement = await approved(i);
    const { id } = await connect(agreement.id);
    i.t.env.MUXAI_MODE = 'live';
    try {
      expect((await list()).filter(({ channel }) => channel === 'SYNTHETIC')).toEqual([]);
      const refusal = await refusesToConnect(agreement.id, {});
      expect(refusal).toMatchObject({
        code: 'UNKNOWN_REFERENCE',
        details: { field: 'profileId' },
      });
      // A row that is there already is of no use either.
      expect(await reason('POST', `/connections/${id}/enabled`, { enabled: true })).toEqual({
        code: 'PROFILE_UNKNOWN',
      });
    } finally {
      i.t.env.MUXAI_MODE = 'demo';
    }
  });

  it('is created switched off, on an address of its profile, and shows its policy', async () => {
    const agreement = await approved(i, { exclusiveUse: true, studioUseAllowed: true });
    const created = await connect(agreement.id);
    expect(created).toMatchObject({
      enabled: false,
      // Where the server says its fixture listens; nobody types it.
      address: `${new URL(i.t.env.SYNTHETIC_SUPPLIER_URL).origin}/contracted/v1`,
      addressApproved: true,
      region: 'local',
      supplierId: agreement.supplierId,
      models: [],
      policy: {
        agreementInForce: true,
        exclusiveUse: true,
        studioUseAllowed: true,
        overage: 'AUTOMATIC_METERED',
        overflow: { behaviour: 'BLOCKED', cap: null },
        usageEvidence: 'SUPPLIER_REPORT',
      },
    });
    const row = await i.t.db.gatewayProvider.findUniqueOrThrow({ where: { id: created.id } });
    expect(row).toMatchObject({
      kind: 'contracted_supplier',
      enabled: false,
      encryptedCredentials: null,
      supplyAgreementId: null,
      options: { ...FIXTURE, region: 'local' },
    });
    expect(await reason('POST', `/connections/${created.id}/enabled`, { enabled: true })).toEqual({
      code: 'NO_ENABLED_MODEL',
    });
    expect((await map(created.id)).models).toMatchObject([{ modelId: MODEL, enabled: true }]);
    expect((await turn(created.id, true)).enabled).toBe(true);
    expect((await turn(created.id, false)).enabled).toBe(false);

    const mine = await i.ok<SupplyConnectionDto[]>(
      'GET',
      `/connections?agreementId=${agreement.id}`,
    );
    expect(mine.map(({ id }) => id)).toEqual([created.id]);
    const account = await newAccount(i, agreement.id, { providerId: created.id });
    expect(account).toMatchObject({
      commercialMode: 'BUNDLE',
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
    });
    const [summary] = await i.directory.accountSummaries([account.id]);
    expect(summary?.commercialMode).toBe('BUNDLE');
    expect(await i.directory.agreement(agreement.id)).toMatchObject({
      exclusiveUse: true,
      approvedOrigins: [],
      overflowCap: null,
    });
  });

  it('pages through the connections of an agreement without a gap or a repeat', async () => {
    const agreement = await approved(i);
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) ids.push((await connect(agreement.id)).id);
    const seen: string[] = [];
    let cursor = '';
    do {
      const res = await i.operator.request(
        'GET',
        `${BASE}/connections?agreementId=${agreement.id}&limit=2${cursor}`,
      );
      const page = res.json<{ data: SupplyConnectionDto[]; nextCursor: string | null }>();
      seen.push(...page.data.map(({ id }) => id));
      cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : '';
    } while (cursor);
    expect(seen.sort()).toEqual(ids.sort());
  });

  it('approves no address of this computer, its network or a cloud key service', async () => {
    const draft = await newAgreement(i, { approvedOrigins: [ORIGIN] });
    const inside = [
      ...['127.0.0.1', '127.9.9.9', '2130706433', '0x7f000001', '0177.0.0.1', '127.1', '[::1]'],
      ...['localhost', 'LOCALHOST.', 'app.localhost', '0.0.0.0', '0', '[::]'],
      ...['10.1.2.3', '0xa.1', '172.16.0.1', '172.31.255.255', '192.168.0.1:8443', '3232235777'],
      ...[
        '169.254.169.254',
        '2852039166',
        '[fd00:ec2::254]',
        '[fe80::1]',
        'metadata.google.internal',
      ],
      ...['[::ffff:10.0.0.1]', '[::ffff:a9fe:a9fe]', '\uff11\uff12\uff17.0.0.1'],
    ];
    for (const host of inside)
      for (const origins of [[`https://${host}`], [ORIGIN, `https://${host}`]])
        expect(
          await i.fails(400, 'PATCH', `/agreements/${draft.id}`, { approvedOrigins: origins }),
          host,
        ).toMatchObject({
          code: 'ADDRESS_NOT_ALLOWED',
          details: { field: 'approvedOrigins' },
        });
    const outside = [
      'https://172.32.0.1',
      'https://11.0.0.1',
      'https://[2606:4700::1111]',
      'https://localhost.example',
      'https://10.0.0.1.example',
      'https://internal.seller.example:8443',
    ];
    expect(
      await i.ok('PATCH', `/agreements/${draft.id}`, { approvedOrigins: outside }),
    ).toMatchObject({ approvedOrigins: outside });
  });

  it('approves no host of a plan for people, in any spelling', async () => {
    const draft = await newAgreement(i);
    for (const host of [
      ...['api.kimi.com', 'API.Kimi.com', 'api.kimi.com.', 'api.kimi.ai'],
      'token-plan.ap-southeast-1.maas.aliyuncs.com',
      'token-plan.cn-beijing.maas.aliyuncs.com',
      'coding-intl.dashscope.aliyuncs.com',
    ])
      expect(
        await i.fails(400, 'PATCH', `/agreements/${draft.id}`, {
          approvedOrigins: [ORIGIN, `https://${host}`],
        }),
        host,
      ).toMatchObject({ code: 'ADDRESS_NOT_ALLOWED', details: { field: 'approvedOrigins' } });
    // This host serves the API as well; the path of the plan is no part of an origin.
    const shared = ['https://api.z.ai'];
    expect(
      await i.ok('PATCH', `/agreements/${draft.id}`, { approvedOrigins: shared }),
    ).toMatchObject({ approvedOrigins: shared });
    for (const path of ['/api/coding/paas/v4', '/api/anthropic'])
      await i.fails(400, 'PATCH', `/agreements/${draft.id}`, {
        approvedOrigins: [`https://api.z.ai${path}`],
      });
  });

  it('refuses what the profile does not offer and every free address', async () => {
    const { id } = await approved(i, { approvedOrigins: [ORIGIN] });
    const cases: [object, string, string][] = [
      [{ profileId: 'unknown' }, 'UNKNOWN_REFERENCE', 'profileId'],
      [{ profileVersion: 9 }, 'UNKNOWN_REFERENCE', 'profileId'],
      [{ commercialMode: 'METERED' }, 'METERED_BELONGS_TO_PROVIDERS', 'commercialMode'],
      [{ commercialMode: 'FIXED' }, 'MODE_NOT_OFFERED', 'commercialMode'],
      [{ region: 'elsewhere' }, 'ADDRESS_NOT_ALLOWED', 'region'],
      [{ address: 'https://other.example' }, 'ADDRESS_NOT_ALLOWED', 'address'],
      [{ address: 'http://127.0.0.1:4999' }, 'ADDRESS_NOT_ALLOWED', 'address'],
      [{ hostLabels: { WorkspaceId: 'abc' } }, 'ADDRESS_NOT_ALLOWED', 'hostLabels'],
      [{ ...NEGOTIATED, address: 'https://other.example' }, 'ADDRESS_NOT_ALLOWED', 'address'],
      [{ ...NEGOTIATED, address: `${ORIGIN}/v2` }, 'ADDRESS_NOT_ALLOWED', 'address'],
      [{ ...NEGOTIATED, region: 'local' }, 'ADDRESS_NOT_ALLOWED', 'region'],
      [
        { profileId: 'zai-api-bundle', address: 'https://other.example' },
        'ADDRESS_NOT_ALLOWED',
        'address',
      ],
    ];
    for (const [extra, code, field] of cases)
      expect(await refusesToConnect(id, extra), JSON.stringify(extra)).toMatchObject({
        code,
        details: { field },
      });
    // D-P3-3: a plan for people is never connected, whatever agreement is on file.
    const interactive = supplierProfiles('demo').filter(
      (profile) => profile.commercialUse === 'INTERACTIVE_ONLY',
    );
    for (const profile of interactive)
      expect(
        await reason('POST', '/connections', {
          name: unique('Connection'),
          agreementId: id,
          profileId: profile.id,
          profileVersion: profile.version,
          commercialMode: 'FIXED',
          accessMethod: 'PROGRAMMATIC_CREDENTIAL',
        }),
      ).toMatchObject({ code: 'PROFILE_NOT_CONNECTABLE' });
    expect(await i.t.db.supplyConnection.count({ where: { agreementId: id } })).toBe(0);
  });

  it('maps models of the profile only, and never mixes fixtures with real models', async () => {
    const { id: agreementId } = await approved(i, { approvedOrigins: [ORIGIN] });
    const { id } = await connect(agreementId);
    const put = (modelId: string, upstreamModel: string) =>
      i.fails(400, 'PUT', `/connections/${id}/models`, {
        models: [{ modelId, upstreamModel, enabled: false }],
      });
    expect((await put(MODEL, 'something-else')).code).toBe('UPSTREAM_MODEL_NOT_IN_PROFILE');
    expect((await put('real-chat', UPSTREAM)).code).toBe('MODEL_MODE_MISMATCH');
    expect((await put('nothing', UPSTREAM)).code).toBe('UNKNOWN_REFERENCE');
    const real = await connect(agreementId, NEGOTIATED);
    for (const modelId of [MODEL, 'real-image'])
      expect(
        (
          await i.fails(400, 'PUT', `/connections/${real.id}/models`, {
            models: [{ modelId, upstreamModel: 'contract-model', enabled: true }],
          })
        ).code,
      ).toBe('MODEL_MODE_MISMATCH');
    await map(real.id, true, 'real-chat', 'contract-model');
    // Another upstream model: the old route stays for the requests that refer to it, switched off.
    const { models } = await map(real.id, true, 'real-chat', 'contract-model-2');
    expect(models).toMatchObject([{ upstreamModel: 'contract-model-2', enabled: true }]);
    expect(
      await i.t.db.providerRoute.findMany({
        where: { providerId: real.id },
        select: { upstreamModel: true, enabled: true },
        orderBy: { upstreamModel: 'asc' },
      }),
    ).toEqual([
      { upstreamModel: 'contract-model', enabled: false },
      { upstreamModel: 'contract-model-2', enabled: true },
    ]);
    const cleared = await i.ok<SupplyConnectionDto>('PUT', `/connections/${real.id}/models`, {
      models: [],
    });
    expect(cleared.models).toMatchObject([{ modelId: 'real-chat', enabled: false }]);
  });

  it('calls a negotiated seller only at an address of the approved agreement', async () => {
    const draft = await newAgreement(i, { approvedOrigins: [ORIGIN, 'https://two.example'] });
    expect((await refusesToConnect(draft.id, NEGOTIATED)).details?.field).toBe('address');
    const { id, address } = await connect(draft.id, { ...NEGOTIATED, address: ORIGIN });
    expect(address).toBe(ORIGIN);
    await map(id, true, 'real-chat', 'contract-model');
    const account = await newAccount(i, draft.id, { providerId: id });
    await i.ok('PUT', `/accounts/${account.id}/credential`, apiKey());
    // The address is on a draft: the key goes nowhere, not even for a free check.
    const refusal = { code: 'AGREEMENT_NOT_APPROVED', params: { status: 'DRAFT' } };
    expect(await reason('POST', `/accounts/${account.id}/verify`)).toEqual(refusal);
    await expect(i.directory.credentialsOf(account.id)).rejects.toMatchObject({
      details: { reason: refusal },
    });
    expect(await reason('POST', `/connections/${id}/enabled`, { enabled: true })).toEqual(refusal);

    await i.ok('POST', `/agreements/${draft.id}/submit`);
    const { version } = await i.ok<SupplierAgreementDto>('GET', `/agreements/${draft.id}`);
    await i.ok('POST', `/agreements/${draft.id}/approve`, approval(version));
    expect((await turn(id, true)).enabled).toBe(true);
    expect(Object.keys(await i.directory.credentialsOf(account.id))).toEqual(['apiKey']);
    // In force, the list cannot be changed; without the address, the next approval switches it off.
    expect(
      await reason('PATCH', `/agreements/${draft.id}`, { approvedOrigins: ['https://x.example'] }),
    ).toMatchObject({ code: 'AGREEMENT_STATUS' });
    await reapprove(draft, { approvedOrigins: ['https://two.example'] });
    expect(await read(id)).toMatchObject({ enabled: false, addressApproved: false });
    const gone = { code: 'ADDRESS_NOT_APPROVED', params: { origin: ORIGIN } };
    expect(await reason('POST', `/connections/${id}/enabled`, { enabled: true })).toEqual(gone);
    await expect(i.directory.credentialsOf(account.id)).rejects.toMatchObject({
      details: { reason: gone },
    });
    expect((await service(account.id)).reasons).toContainEqual({
      code: 'ADDRESS_NOT_APPROVED',
      params: { origin: ORIGIN },
      remediation: 'APPROVE_ADDRESS',
      target: { type: 'AGREEMENT', id: draft.id },
    });
    // The stored key was entered for the old address.
    expect(await reason('PATCH', `/connections/${id}`, { address: 'https://two.example' })).toEqual(
      { code: 'CREDENTIALS_STORED', params: { credentials: 1 } },
    );
    await i.ok('DELETE', `/accounts/${account.id}/credential`);
    const moved = await i.ok<SupplyConnectionDto>('PATCH', `/connections/${id}`, {
      address: 'https://two.example',
    });
    expect(moved).toMatchObject({ address: 'https://two.example', addressApproved: true });
  });

  it('keeps an account and its connection under one agreement', async () => {
    const [one, two] = [await approved(i), await approved(i)];
    const { id } = await connect(one.id);
    const body = {
      displayName: unique('Account'),
      agreementId: two.id,
      providerId: id,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    };
    expect((await i.fails(409, 'POST', '/accounts', body)).code).toBe(
      'CONNECTION_OF_OTHER_AGREEMENT',
    );
    const other = await newAccount(i, two.id);
    expect((await i.fails(409, 'PATCH', `/accounts/${other.id}`, { providerId: id })).code).toBe(
      'CONNECTION_OF_OTHER_AGREEMENT',
    );
  });

  it('keeps a portal login pending: no secret, no way out of the setup, what to ask for', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const pending = await connect(agreement.id, {
      ...NEGOTIATED,
      commercialMode: 'FIXED',
      accessMethod: 'PORTAL_LOGIN_ONLY',
    });
    expect(pending).toMatchObject({
      address: null,
      addressApproved: false,
      askSellerFor: ['A service key of the contract.'],
    });
    await map(pending.id, true, 'real-chat', 'contract-model');
    const account = await newAccount(i, agreement.id, { providerId: pending.id });
    await i.ok('POST', `/accounts/${account.id}/terms`, term(i));
    const code = { code: 'PENDING_TECHNICAL_ACCESS' };
    const path = `/accounts/${account.id}`;
    expect(await reason('PUT', `${path}/credential`, apiKey())).toEqual(code);
    expect(await reason('POST', `${path}/verify`)).toEqual(code);
    expect(await reason('POST', `${path}/routing`, { enabled: true })).toEqual(code);
    for (const to of ['PENDING_VERIFICATION', 'READY', 'ACTIVE', 'MAINTENANCE'])
      expect((await i.fails(409, 'POST', `${path}/transition`, { ...activate, to })).code).toBe(
        'SUPPLY_ACTION_REFUSED',
      );
    expect(await reason('POST', `/connections/${pending.id}/enabled`, { enabled: true })).toEqual(
      code,
    );
    // Not through a job either, nor through the way around over a stopped state.
    const cause = { kind: 'verification', actorUserId: null, reason: 'x' } as const;
    await expect(
      i.directory.transition(account.id, 'PENDING_VERIFICATION', cause),
    ).rejects.toMatchObject({ details: { reason: code } });
    await i.ok('POST', `${path}/transition`, { to: 'DISABLED', reason: 'not needed now' });
    expect(await reason('POST', `${path}/transition`, { ...activate, to: 'READY' })).toEqual(code);
    // And the database keeps a secret out whatever the code does.
    await expect(
      i.t.db.supplyCredential.create({
        data: {
          id: randomUUID(),
          supplierId: agreement.supplierId,
          agreementId: agreement.id,
          providerId: pending.id,
          kind: 'API_KEY',
          encryptedSecret: Buffer.from('x'),
          updatedByUserId: i.actor.userId,
        },
      }),
    ).rejects.toThrow(/portal login only/);
    const status = await service(account.id);
    expect(status.eligible).toBe(false);
    expect(status.reasons[0]).toEqual({
      code: 'PENDING_TECHNICAL_ACCESS',
      remediation: 'ASK_SELLER_FOR_TECHNICAL_ACCESS',
      target: { type: 'CONNECTION', id: pending.id },
    });
    expect(status.reasons.map((entry) => entry.code)).not.toContain('CREDENTIAL_MISSING');
    expect(await i.ok('GET', path)).toMatchObject({
      accessMethod: 'PORTAL_LOGIN_ONLY',
      credentialId: null,
      lastCheck: null,
    });

    // The seller issues a key: the one approved address is taken, and the setup goes on.
    const open = await i.ok<SupplyConnectionDto>('PATCH', `/connections/${pending.id}`, {
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
    });
    expect(open).toMatchObject({ address: ORIGIN, askSellerFor: [] });
    await i.ok('PUT', `${path}/credential`, apiKey());
    expect(
      await reason('PATCH', `/connections/${pending.id}`, { accessMethod: 'PORTAL_LOGIN_ONLY' }),
    ).toMatchObject({ code: 'CREDENTIALS_STORED' });
  });

  it('refuses a key of a plan for people and a kind the product does not take', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const { id: providerId } = await connect(agreement.id, NEGOTIATED);
    const { id } = await newAccount(i, agreement.id, { providerId });
    const put = (credential: object) =>
      i.fails(400, 'PUT', `/accounts/${id}/credential`, { credential });
    const personal = `personal-${randomUUID()}`;
    const refusal = await put({ kind: 'API_KEY', fields: { apiKey: personal } });
    expect(refusal.code).toBe('CREDENTIAL_INTERACTIVE_ONLY');
    expect(JSON.stringify(refusal)).not.toContain(personal);
    expect(
      (await put({ kind: 'DOCUMENTED_TOKEN', fields: { accessToken: randomUUID() } })).code,
    ).toBe('CREDENTIAL_KIND_NOT_OFFERED');
    expect(await i.t.db.supplyCredential.count({ where: { providerId } })).toBe(0);
  });

  it('stores what a check found; "not checked" is no pass and no failure', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const { id: providerId } = await connect(agreement.id, NEGOTIATED);
    const account = await newAccount(i, agreement.id, { providerId });
    const verify = () => i.ok<SupplyVerificationDto>('POST', `/accounts/${account.id}/verify`);
    await i.ok('PUT', `/accounts/${account.id}/credential`, apiKey());
    check = 'VERIFICATION_PENDING';
    expect(await verify()).toMatchObject({
      ok: false,
      status: 'VERIFICATION_PENDING',
      account: {
        state: 'PENDING_VERIFICATION',
        lastVerificationOk: null,
        lastCheck: { ok: false, status: 'VERIFICATION_PENDING' },
        lastError: null,
      },
    });
    expect(await reason('POST', `/accounts/${account.id}/transition`, activate)).toMatchObject({
      code: 'TRANSITION_NOT_ALLOWED',
    });
    check = 'INVALID_SECRET_OR_REGION';
    expect(await verify()).toMatchObject({
      ok: false,
      status: 'INVALID_SECRET_OR_REGION',
      account: {
        state: 'PENDING_VERIFICATION',
        lastVerificationOk: false,
        lastError: { source: 'CHECK', code: 'INVALID_SECRET_OR_REGION' },
      },
    });
    check = 'ACCOUNT_RESTRICTED';
    expect(await verify()).toMatchObject({
      ok: false,
      account: {
        state: 'PENDING_VERIFICATION',
        lastCheck: { ok: false, status: 'ACCOUNT_RESTRICTED' },
        lastError: { source: 'CHECK', code: 'ACCOUNT_RESTRICTED' },
      },
    });
    check = 'VERIFIED';
    expect(await verify()).toMatchObject({
      ok: true,
      account: { state: 'READY', lastCheck: { ok: true }, lastError: null },
    });
    // Another key: nothing is known about it.
    await i.ok('PUT', `/accounts/${account.id}/credential`, apiKey());
    expect(await i.ok('GET', `/accounts/${account.id}`)).toMatchObject({
      state: 'PENDING_VERIFICATION',
      lastCheck: null,
    });
  });

  it('lets an operator vouch where the seller has no free check, and never calls it a pass', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const { id: providerId } = await connect(agreement.id, NEGOTIATED);
    const { id } = await newAccount(i, agreement.id, { providerId });
    const path = `/accounts/${id}`;
    const get = () => i.ok<SupplyAccountDto>('GET', path);
    const offered = async () =>
      (await get()).allowedActions.find(({ action }) => action === 'attest');
    const attestation = { evidence: 'LIVE_SMOKE_RUN', reference: 'smoke run 2026-12-24 no. 3' };
    const move = (to: string, extra: object = {}) => ({ to, reason: 'reviewed', ...extra });
    expect((await offered())?.allowed).toBe(false);
    await i.ok('PUT', `${path}/credential`, apiKey());
    await i.ok('POST', `${path}/terms`, term(i));
    check = 'VERIFICATION_PENDING';
    await i.ok('POST', `${path}/verify`);
    expect((await offered())?.allowed).toBe(true);
    // By hand only with the evidence, whichever way round the states.
    const required = { code: 'ATTESTATION_REQUIRED' };
    expect(await reason('POST', `${path}/transition`, move('READY'))).toEqual(required);
    await i.ok('POST', `${path}/transition`, move('SUSPENDED'));
    for (const to of ['READY', 'ACTIVE'])
      expect(await reason('POST', `${path}/transition`, move(to))).toEqual(required);
    for (const body of [
      move('ACTIVE', { attestation }),
      move('READY', { attestation: { ...attestation, reference: ' ' } }),
      move('READY', { attestation: { ...attestation, evidence: 'TRUST_ME' } }),
      move('READY', { attestation: null }),
    ])
      await i.fails(400, 'POST', `${path}/transition`, body);
    // Nobody but a person: a job has not seen any evidence.
    await i.t.db.supplyAccount.update({
      where: { id },
      data: { state: 'PENDING_VERIFICATION' },
    });
    await expect(
      i.directory.transition(id, 'READY', {
        kind: 'verification',
        actorUserId: null,
        reason: 'x',
      }),
    ).rejects.toMatchObject({ details: { reason: { code: 'CONNECTION_NOT_VERIFIED' } } });

    const attested = await i.ok<SupplyAccountDto>(
      'POST',
      `${path}/transition`,
      move('READY', { attestation }),
    );
    expect(attested).toMatchObject({
      state: 'READY',
      attestation: { ...attestation, byUserId: i.actor.userId, at: expect.any(String) },
      lastCheck: { ok: false, status: 'VERIFICATION_PENDING' },
      lastVerificationOk: null,
    });
    expect(
      await i.t.db.auditLogEntry.count({
        where: { action: 'supply.account.attested', targetId: id, actorId: i.actor.userId },
      }),
    ).toBe(1);
    const [event] = await i.t.db.supplyAccountEvent.findMany({
      where: { accountId: id, toState: 'READY' },
    });
    expect(event?.metadata).toEqual({ attestation });
    expect((await i.ok<SupplyAccountDto>('POST', `${path}/transition`, activate)).state).toBe(
      'ACTIVE',
    );
    expect((await service(id)).reasons).toContainEqual(
      expect.objectContaining({
        code: 'NOT_VERIFIED',
        params: { attestedAt: attested.attestation?.at },
      }),
    );
    // Another "not checked" changes nothing; a check that failed counts more than the word.
    await i.ok('POST', `${path}/verify`);
    expect((await get()).attestation).toEqual(attested.attestation);
    await i.ok('POST', `${path}/transition`, move('MAINTENANCE'));
    check = 'INVALID_SECRET';
    await i.ok('POST', `${path}/verify`);
    const failed = { code: 'CONNECTION_NOT_VERIFIED' };
    expect(await reason('POST', `${path}/transition`, activate)).toEqual(failed);
    await i.ok('POST', `${path}/transition`, move('PENDING_VERIFICATION'));
    expect(await reason('POST', `${path}/transition`, move('READY', { attestation }))).toEqual(
      failed,
    );
    // The word was about that credential only.
    await i.ok('PUT', `${path}/credential`, apiKey());
    expect(await get()).toMatchObject({ attestation: null, lastCheck: null });
  });

  it('takes no word where a check exists or no access does', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const word = {
      to: 'READY',
      reason: 'reviewed',
      attestation: { evidence: 'SELLER_CONFIRMATION', reference: 'letter 7' },
    };
    const { id: providerId } = await connect(agreement.id);
    const checked = await newAccount(i, agreement.id, { providerId });
    await i.ok('PUT', `/accounts/${checked.id}/credential`, apiKey());
    const path = `/accounts/${checked.id}/transition`;
    expect(await reason('POST', path, word)).toEqual({ code: 'ATTESTATION_NOT_NEEDED' });
    expect(await reason('POST', path, { to: 'READY', reason: 'by hand' })).toEqual({
      code: 'CONNECTION_NOT_VERIFIED',
    });
    // A connection of Phase 2 has no profile: by hand as before, and nothing to vouch for.
    const plain = await newAccount(i, agreement.id);
    await i.ok('PUT', `/accounts/${plain.id}/credential`, apiKey());
    expect(await reason('POST', `/accounts/${plain.id}/transition`, word)).toEqual({
      code: 'ATTESTATION_NOT_NEEDED',
    });
    await i.ok('POST', `/accounts/${plain.id}/transition`, { to: 'READY', reason: 'by hand' });

    const portal = await connect(agreement.id, {
      ...NEGOTIATED,
      accessMethod: 'PORTAL_LOGIN_ONLY',
    });
    const pending = await newAccount(i, agreement.id, { providerId: portal.id });
    for (const state of ['PENDING_VERIFICATION', 'DISABLED'] as const) {
      await i.t.db.supplyAccount.update({ where: { id: pending.id }, data: { state } });
      expect(await reason('POST', `/accounts/${pending.id}/transition`, word)).toEqual({
        code: 'PENDING_TECHNICAL_ACCESS',
      });
    }
    await expect(
      i.t.db.supplyAccount.update({
        where: { id: pending.id },
        data: { attestedAt: new Date() },
      }),
    ).rejects.toThrow(/supply_accounts_attestation/);
  });

  it('reads the balance with the quota and shows it as the seller sent it', async () => {
    const agreement = await approved(i);
    const { id: providerId } = await connect(agreement.id);
    const { id } = await readyAccount(agreement.id, providerId);
    const refresh = () => i.ok<SupplyQuotaRefreshDto>('POST', `/accounts/${id}/refresh-quota`);
    const report = {
      source: 'supplier',
      reportedAt: i.at(0),
      available: true,
      balances: [{ currency: 'CNY', total: '-0.50', granted: null, toppedUp: '10.123456' }],
    };
    balance = () => Promise.resolve({ supported: true, value: report });
    expect(await refresh()).toMatchObject({
      supported: false,
      balance: true,
      account: { balance: report, lastSyncAt: report.reportedAt, lastError: null },
    });
    const secret = `sk-${randomUUID()}`;
    balance = () => Promise.reject(new Error(`no balance for ${secret}`));
    const failed = await refresh();
    expect(failed).toMatchObject({
      balance: false,
      account: { balance: report, lastError: { source: 'SYNC' } },
    });
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it('takes no second key of one seller account as more capacity', async () => {
    const agreement = await approved(i);
    const other = await approved(i, { supplierId: agreement.supplierId });
    const { id: providerId } = await connect(agreement.id);
    await map(providerId);
    const missing = { code: 'REFERENCE_MISSING' };
    const reference = unique('org');
    const first = await readyAccount(agreement.id, providerId);
    const second = await readyAccount(agreement.id, providerId);
    const rename = (id: string, supplierAccountReference: string | null) => ({
      path: `/accounts/${id}`,
      body: { supplierAccountReference },
    });
    const edit = ({ path, body }: ReturnType<typeof rename>) => i.ok('PATCH', path, body);
    const route = (id: string, enabled = true) =>
      i.ok('POST', `/accounts/${id}/routing`, { enabled });
    await edit(rename(first.id, reference));
    await edit(rename(second.id, null));

    // Another key, and nothing that says whose it is: the button and the endpoint agree.
    await route(first.id);
    expect(await reason('POST', `/accounts/${second.id}/routing`, { enabled: true })).toEqual(
      missing,
    );
    const shown = await i.ok<SupplyAccountDto>('GET', `/accounts/${second.id}`);
    expect(shown.allowedActions).toContainEqual({
      action: 'enable_routing',
      allowed: false,
      disabledReason: missing,
    });
    const bulk = await i.ok<{ results: object[] }>('POST', '/accounts/bulk', {
      action: 'enable_routing',
      accountIds: [second.id],
    });
    expect(JSON.stringify(bulk)).toContain('REFERENCE_MISSING');

    // Saying the truth is refused, too: it is one account. Also when both share a quota group.
    const group = await i.ok<{ id: string }>('POST', '/quota-groups', {
      agreementId: agreement.id,
      name: unique('Group'),
    });
    for (const { id } of [first, second])
      await i.ok('PATCH', `/accounts/${id}`, { quotaGroupId: group.id });
    const taken = rename(second.id, reference);
    expect((await i.fails(409, 'PATCH', taken.path, taken.body)).code).toBe('REFERENCE_TAKEN');
    const elsewhere = await i.fails(409, 'POST', '/accounts', {
      displayName: unique('Account'),
      agreementId: other.id,
      providerId: (await connect(other.id)).id,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      supplierAccountReference: reference,
    });
    expect(elsewhere).toMatchObject({
      code: 'REFERENCE_TAKEN',
      details: { accountId: first.id },
    });

    // While it serves, the reference can be corrected but not removed.
    const cleared = rename(first.id, null);
    expect(await reason('PATCH', cleared.path, cleared.body)).toEqual(missing);
    await edit(rename(first.id, unique('org')));
    await route(first.id, false);
    await edit(cleared);

    // A real second account has its own.
    await edit(rename(second.id, unique('org')));
    await route(second.id);

    // Without a profile nothing is known about the keys: as before.
    const plain = await readyAccount(agreement.id, `provider-${randomUUID()}`);
    await edit(rename(plain.id, null));
    await route(plain.id);

    // Routing that was on before this rule: the account does not come into service with it.
    const old = await readyAccount(agreement.id, providerId);
    await i.t.db.supplyAccount.update({
      where: { id: old.id },
      data: { routingEnabled: true, supplierAccountReference: null },
    });
    expect(await reason('POST', `/accounts/${old.id}/transition`, activate)).toEqual(missing);
    await i.ok('PATCH', `/accounts/${old.id}`, { notes: 'other edits still work' });
    await route(old.id, false);
    await i.ok('POST', `/accounts/${old.id}/transition`, activate);
  });

  it('knows one seller behind several supplier records, and two sellers apart', async () => {
    const reference = { supplierAccountReference: unique('org') };
    const agreements = [await approved(i), await approved(i, { approvedOrigins: [ORIGIN] })];
    const [one, two] = agreements.map(({ id }) => id) as [string, string];
    const first = await newAccount(i, one, { providerId: (await connect(one)).id, ...reference });
    const second = await newAccount(i, two, { providerId: (await connect(two)).id });
    const taken = { code: 'REFERENCE_TAKEN', details: { accountId: first.id } };
    expect(await i.fails(409, 'PATCH', `/accounts/${second.id}`, reference)).toMatchObject(taken);
    // Without a profile the seller is not known; behind one it is, also when that comes later.
    const plain = await newAccount(i, two, reference);
    const { id: providerId } = await connect(two);
    expect(await i.fails(409, 'PATCH', `/accounts/${plain.id}`, { providerId })).toMatchObject(
      taken,
    );
    // Two accounts of before this rule: neither gets routing.
    const ready = [await readyAccount(one, first.providerId), await readyAccount(two, providerId)];
    const same = unique('org');
    for (const { id } of ready)
      await i.t.db.supplyAccount.update({
        where: { id },
        data: { supplierAccountReference: same },
      });
    for (const [n, { id }] of ready.entries())
      expect(await reason('POST', `/accounts/${id}/routing`, { enabled: true })).toEqual({
        code: 'REFERENCE_OF_OTHER_ACCOUNT',
        params: { accountId: ready[1 - n]!.id },
      });
    const lookup = i.t.app.get(ConnectionLookup);
    const { profiles } = lookup;
    Object.assign(lookup, {
      profiles: () => [...profiles(), { ...negotiated, id: 'other-seller', seller: 'Another one' }],
    });
    try {
      const { id: strange } = await connect(two, {
        ...NEGOTIATED,
        profileId: 'other-seller',
        commercialMode: 'FIXED',
      });
      const third = await approved(i, { approvedOrigins: [ORIGIN] });
      await i.t.db.supplyConnection.update({
        where: { providerId: strange },
        data: { agreementId: third.id, supplierId: third.supplierId },
      });
      await newAccount(i, third.id, { providerId: strange, ...reference });
    } finally {
      Object.assign(lookup, { profiles });
    }
  });

  it('gives one reference of a seller to one account when two suppliers claim at once', async () => {
    const sides = await Promise.all(
      [approved(i), approved(i)].map(async (agreement) => {
        const { id } = await agreement;
        const { id: providerId } = await connect(id);
        return { id, providerId };
      }),
    );
    for (let round = 0; round < 5; round += 1) {
      const references = [unique('org'), unique('org')];
      // Every account of one side wants what one of the other side wants, in opposite order.
      const claims = await Promise.all(
        sides.flatMap(({ id, providerId }, side) =>
          (side === 0 ? references : references.toReversed()).map(async (reference) => ({
            reference,
            account: await newAccount(i, id, { providerId }),
          })),
        ),
      );
      const answers = await Promise.all(
        claims.map(({ account, reference }) =>
          i.operator.request('PATCH', `${BASE}/accounts/${account.id}`, {
            supplierAccountReference: reference,
          }),
        ),
      );
      for (const wanted of references)
        expect(
          answers
            .filter((_, n) => claims[n]!.reference === wanted)
            .map((res) => res.json<{ error?: { code: string } }>().error?.code ?? 'stored')
            .sort(),
        ).toEqual(['REFERENCE_TAKEN', 'stored']);
    }
  });

  it('puts nothing into service behind a connection without its record', async () => {
    const agreement = await approved(i);
    const { id: recorded } = await connect(agreement.id);
    const account = await readyAccount(agreement.id, recorded);
    const { id } = account;
    // The record itself cannot be deleted, so the row is made without one.
    const row = await i.t.db.gatewayProvider.findUniqueOrThrow({ where: { id: recorded } });
    const { id: providerId } = await i.t.db.gatewayProvider.create({
      data: {
        kind: row.kind,
        name: unique('Bare'),
        baseUrl: row.baseUrl,
        options: row.options as object,
        supplyType: row.supplyType,
        supplierId: row.supplierId,
        enabled: true,
      },
    });
    await i.t.db.supplyAccount.update({ where: { id }, data: { providerId } });
    const code = { code: 'CONNECTION_NOT_RECORDED' };
    expect(await reason('POST', `/accounts/${id}/routing`, { enabled: true })).toEqual(code);
    expect(await reason('POST', `/accounts/${id}/transition`, activate)).toEqual(code);
    expect(await reason('POST', `/accounts/${id}/verify`)).toEqual(code);
    expect(await reason('PUT', `/accounts/${id}/credential`, apiKey())).toEqual(code);
    const { displayName, agreementId, supplyType } = account;
    expect(
      await reason('POST', '/accounts', { displayName, agreementId, supplyType, providerId }),
    ).toEqual(code);
    await expect(i.directory.credentialsOf(id)).rejects.toMatchObject({
      details: { reason: code },
    });
    expect((await service(id)).eligible).toBe(false);
    // The capacity engine has it under its gate, which it cannot pass.
    const facts = (await i.directory.overageFacts([id])).get(id);
    expect(facts).toMatchObject({ chargeUnits: [], modelIds: [] });
    expect(underGate(facts!)).toBe(true);
    expect((await i.directory.capacityScopes(id))?.overage).toEqual(facts);
    const gaps = await (realGate as SupplyCapacityPort).overageControlGaps([id]);
    expect(gaps.get(id)).toContain('NO_BOUNDING_QUOTA');
    await i.fails(404, 'GET', `/connections/${providerId}`);
    // Stopping works as always.
    await i.ok('POST', `/accounts/${id}/transition`, { to: 'DISABLED', reason: 'no record' });
  });

  it('gives the overage gate its facts, from the approved agreement only', async () => {
    const draft = await newAgreement(i, { exclusiveUse: true, overflowCap: '5' });
    const { id: providerId } = await connect(draft.id, { commercialMode: 'HYBRID' });
    await map(providerId);
    const [account, plain] = [
      await newAccount(i, draft.id, { providerId }),
      await newAccount(i, draft.id),
    ];
    const facts = {
      commercialMode: 'HYBRID',
      overage: fixture.overage,
      supplierHardStopAvailable: fixture.supplierHardStopAvailable,
      quotaReport: fixture.quota !== null,
      chargeUnits: fixture.chargeUnits,
      modelIds: [MODEL],
    };
    const read2 = () => i.directory.overageFacts([account.id, plain.id]);
    expect(await read2()).toEqual(
      new Map([[account.id, { ...facts, exclusiveUse: false, overflowCap: null }]]),
    );
    await i.ok('POST', `/agreements/${draft.id}/submit`);
    const { version } = await i.ok<SupplierAgreementDto>('GET', `/agreements/${draft.id}`);
    await i.ok('POST', `/agreements/${draft.id}/approve`, approval(version));
    const approvedFacts = { ...facts, exclusiveUse: true, overflowCap: 5_000_000_000n };
    expect(await read2()).toEqual(new Map([[account.id, approvedFacts]]));
    expect((await i.directory.capacityScopes(account.id))?.overage).toEqual(approvedFacts);
    expect((await i.directory.capacityScopes(plain.id))?.overage).toBeNull();
    await map(providerId, false);
    expect(
      await i.t.db.$transaction((transaction) =>
        i.directory.overageFacts([account.id], { transaction }),
      ),
    ).toEqual(new Map([[account.id, { ...approvedFacts, modelIds: [] }]]));
  });

  it('puts a bundle into service only when nothing can run over it', async () => {
    const agreement = await approved(i);
    const { id: providerId } = await connect(agreement.id);
    await map(providerId);
    const { id } = await readyAccount(agreement.id, providerId);
    gaps.set(id, ['NO_BOUNDING_QUOTA', 'NOT_EXCLUSIVE_USE', 'NO_SUPPLIER_USAGE_REPORT']);
    const refusal = {
      code: 'OVERAGE_CONTROL',
      params: { accountId: id, gaps: 'NO_BOUNDING_QUOTA,NOT_EXCLUSIVE_USE' },
    };
    expect(await reason('POST', `/accounts/${id}/transition`, activate)).toEqual(refusal);
    expect(await reason('POST', `/accounts/${id}/routing`, { enabled: true })).toEqual(refusal);
    expect((await read(providerId)).policy?.overageControl).toEqual([
      expect.objectContaining({
        accountId: id,
        gaps: ['NO_BOUNDING_QUOTA', 'NOT_EXCLUSIVE_USE', 'NO_SUPPLIER_USAGE_REPORT'],
        blocking: ['NO_BOUNDING_QUOTA', 'NOT_EXCLUSIVE_USE'],
      }),
    ]);
    gaps.set(id, ['NO_SUPPLIER_USAGE_REPORT']);
    await i.ok('POST', `/accounts/${id}/transition`, activate);
    await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
    await turn(providerId, true);
    expect((await service(id)).warnings).toEqual(['NO_SUPPLIER_USAGE_REPORT']);
    // Nothing about it changes while it serves; stopping works at once and asks nobody.
    expect(
      await reason('PATCH', `/connections/${providerId}`, { commercialMode: 'HYBRID' }),
    ).toEqual({ code: 'CONNECTION_IN_SERVICE' });
    gaps.set(id, ['STALE_SNAPSHOT_ALLOWED']);
    asked = [];
    await turn(providerId, false);
    expect(asked.length).toBe(1); // of the read
    // The account still has its routing on, so the connection is asked about it.
    expect(await reason('POST', `/connections/${providerId}/enabled`, { enabled: true })).toEqual({
      code: 'OVERAGE_CONTROL',
      params: { accountId: id, gaps: 'STALE_SNAPSHOT_ALLOWED' },
    });
    await i.ok('POST', `/accounts/${id}/routing`, { enabled: false });
    await i.ok('POST', `/accounts/${id}/transition`, { to: 'MAINTENANCE', reason: 'pause' });
    expect(await reason('POST', `/accounts/${id}/transition`, activate)).toMatchObject({
      code: 'OVERAGE_CONTROL',
    });
    expect((await service(id)).reasons.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['OVERAGE_CONTROL', 'ACCOUNT_STATE', 'ROUTING_OFF']),
    );
  });

  it('refuses a bundle by the gate of the capacity engine, and no account outside that gate', async () => {
    const target = i.t.app.get(OverageControlService) as unknown as { capacity: object };
    const answers = target.capacity;
    target.capacity = realGate;
    try {
      const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
      const { id: providerId } = await connect(agreement.id);
      await map(providerId);
      const { id } = await readyAccount(agreement.id, providerId);
      const refusal = {
        code: 'OVERAGE_CONTROL',
        params: {
          accountId: id,
          gaps: 'NO_SUPPLIER_HARD_STOP,NO_BOUNDING_QUOTA,NOT_EXCLUSIVE_USE',
        },
      };
      expect(await reason('POST', `/accounts/${id}/transition`, activate)).toEqual(refusal);
      expect(await reason('POST', `/accounts/${id}/routing`, { enabled: true })).toEqual(refusal);
      expect((await service(id)).reasons).toContainEqual(
        expect.objectContaining({
          code: 'OVERAGE_CONTROL',
          params: { gaps: refusal.params.gaps },
        }),
      );
      expect((await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).state).toBe('READY');

      // A seller that stops by itself, and a provider without a profile.
      const stops = await connect(agreement.id, { ...NEGOTIATED, commercialMode: 'FIXED' });
      await map(stops.id, true, 'real-chat', 'contract-model');
      const fixed = await readyAccount(agreement.id, stops.id);
      const plain = await readyAccount(agreement.id, `provider-${randomUUID()}`);
      for (const account of [fixed, plain]) {
        await i.ok('POST', `/accounts/${account.id}/transition`, activate);
        await i.ok('POST', `/accounts/${account.id}/routing`, { enabled: true });
      }
      expect((await turn(stops.id, true)).policy?.overageControl).toEqual([]);
    } finally {
      target.capacity = answers;
    }
  });

  it('asks for exactly the accounts that the capacity engine has under its gate', () => {
    for (const overage of [...OVERAGE_BEHAVIOURS, null])
      for (const commercialMode of COMMERCIAL_MODES)
        for (const status of AGREEMENT_STATUSES)
          for (const overflowCap of [null, 0n, 5n]) {
            const connection: ConnectionFacts = {
              id: 'c',
              agreementId: 'a',
              commercialMode,
              accessMethod: 'PROGRAMMATIC_CREDENTIAL',
              ref: null,
              profile: overage && { ...fixture, overage },
              baseUrl: null,
              enabled: false,
              agreement: { status, approvedOrigins: [], overflowCap },
            };
            // As the directory reports them.
            const facts: AccountOverageFacts = {
              commercialMode,
              overage: overage ?? 'UNKNOWN',
              supplierHardStopAvailable: false,
              quotaReport: false,
              chargeUnits: [],
              modelIds: [],
              exclusiveUse: false,
              overflowCap: status === 'APPROVED' ? overflowCap : null,
            };
            expect(
              needsOverageControl(connection),
              JSON.stringify([overage, commercialMode, status, String(overflowCap)]),
            ).toBe(underGate(facts));
          }
    expect(needsOverageControl(null)).toBe(false);
  });

  it('is not safe when the capacity engine gives no answer', async () => {
    const agreement = await approved(i);
    const { id: providerId } = await connect(agreement.id);
    const { id } = await readyAccount(agreement.id, providerId);
    const target = i.t.app.get(OverageControlService) as unknown as {
      capacity?: object | undefined;
    };
    const { capacity } = target;
    // An answer about other accounts is none about this one.
    target.capacity = { overageControlGaps: () => Promise.resolve(new Map()) };
    try {
      expect(await reason('POST', `/accounts/${id}/transition`, activate)).toEqual({
        code: 'OVERAGE_CONTROL',
        params: { accountId: id, gaps: 'UNKNOWN' },
      });
      target.capacity = undefined;
      expect((await i.fails(503, 'POST', `/accounts/${id}/transition`, activate)).code).toBe(
        'supply_port_unavailable',
      );
      expect((await read(providerId)).policy?.overageControl[0]?.gaps).toBeNull();
      expect((await service(id)).reasons).toContainEqual(
        expect.objectContaining({ code: 'OVERAGE_CONTROL', params: { gaps: 'UNKNOWN' } }),
      );
    } finally {
      target.capacity = capacity;
    }
  });

  it('needs the overflow of the agreement for a hybrid, and an approval for a new cap', async () => {
    const agreement = await approved(i);
    const { id: providerId } = await connect(agreement.id, { commercialMode: 'HYBRID' });
    await map(providerId);
    const { id } = await readyAccount(agreement.id, providerId);
    const refusal = { code: 'OVERFLOW_NOT_AUTHORIZED' };
    expect(await reason('POST', `/accounts/${id}/transition`, activate)).toEqual(refusal);
    expect(await reason('POST', `/connections/${providerId}/enabled`, { enabled: true })).toEqual(
      refusal,
    );
    const after = await reapprove(agreement, { overflowCap: '50' });
    expect(after.overflowCap).toBe('50.000000000');
    asked = [];
    const [record] = await i.t.db.supplierAgreementApproval.findMany({
      where: { agreementId: agreement.id },
      orderBy: { approvedAt: 'desc' },
    });
    expect(record?.terms).toMatchObject({ overflowCap: '50.000000000' });
    expect((await i.directory.agreement(agreement.id))?.overflowCap).toBe(50_000_000_000n);
    await i.ok('POST', `/accounts/${id}/transition`, activate);
    await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
    const open = await turn(providerId, true);
    expect(open.policy?.overflow).toEqual({
      behaviour: 'METERED_UP_TO_CAP',
      cap: '50.000000000',
    });
    // Its overflow has to be under control as well: activation, routing and enabling asked.
    expect(asked.slice(0, 3)).toEqual([[id], [id], [id]]);
    // Without the clause the next approval stops the connection.
    await reapprove(agreement, { overflowCap: null });
    expect((await read(providerId)).enabled).toBe(false);
  });

  it('blocks activation with metered overflow and no supplier profile', async () => {
    const target = i.t.app.get(OverageControlService) as unknown as { capacity: object };
    const answers = target.capacity;
    target.capacity = realGate;
    try {
      const agreement = await approved(i);
      const plain = await readyAccount(agreement.id, `provider-${randomUUID()}`);
      await i.ok('POST', '/quota-definitions', {
        scope: 'ACCOUNT',
        scopeId: plain.id,
        unit: 'TOKENS_TOTAL',
        window: { kind: 'FIXED', renews: false, anchorAt: i.at(0), seconds: 30 * 86_400 },
        overflowMetered: true,
        allowance: '1000000',
      });
      expect(await reason('POST', `/accounts/${plain.id}/transition`, activate)).toMatchObject({
        code: 'OVERAGE_CONTROL',
        params: { gaps: 'NO_SUPPLIER_HARD_STOP' },
      });
    } finally {
      target.capacity = answers;
    }
  });

  it('puts a hybrid with a cap into service only when its overflow has a rate', async () => {
    const target = i.t.app.get(OverageControlService) as unknown as { capacity: object };
    const answers = target.capacity;
    target.capacity = realGate;
    try {
      const agreement = await approved(i, { overflowCap: '50' });
      const { id: providerId } = await connect(agreement.id, { commercialMode: 'HYBRID' });
      await map(providerId);
      const { id } = await readyAccount(agreement.id, providerId);
      const path = `/accounts/${id}`;
      const plain = await newAccount(i, agreement.id);
      await i.ok('POST', `/accounts/${plain.id}/terms`, term(i));
      for (const scopeId of [id, plain.id])
        await i.ok('POST', '/quota-definitions', {
          scope: 'ACCOUNT',
          scopeId,
          unit: 'TOKENS_TOTAL',
          window: { kind: 'FIXED', renews: false, anchorAt: i.at(0), seconds: 30 * 86_400 },
          overflowMetered: true,
          allowance: '1000000',
        });
      // Without a profile the engine names no gap, but it refuses every request.
      expect((await service(plain.id)).reasons).toContainEqual(
        expect.objectContaining({ code: 'OVERAGE_CONTROL', params: { gaps: 'UNKNOWN' } }),
      );
      const pool = await i.ok<{ id: string }>('POST', '/pools', { name: unique('Pool') });
      await i.ok('PUT', `/pools/${pool.id}/members/${id}`, { weight: 1 });
      const { id: termId } = await i.t.db.supplyTerm.findFirstOrThrow({
        where: { accountId: id },
      });
      const price = { input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n };
      const publish = (overflow: object) =>
        i.t.db.supplyCostRate.create({
          data: {
            versionId: randomUUID(),
            accountId: id,
            ...price,
            ...overflow,
            termId,
            landedCost: 1n,
            allowance: 1n,
            allowanceUnit: 'TOKENS_TOTAL',
            targetUtilizationBps: 10_000,
            validFrom: i.t.clock.now(),
            createdByUserId: 'op',
          },
        });
      await publish({});

      const named = ['NO_OVERFLOW_RATE'];
      const gap = { code: 'OVERAGE_CONTROL', params: { gaps: 'NO_OVERFLOW_RATE' } };
      const refusal = { code: gap.code, params: { accountId: id, ...gap.params } };
      expect(await reason('POST', `${path}/transition`, activate)).toEqual(refusal);
      expect(await reason('POST', `${path}/routing`, { enabled: true })).toEqual(refusal);
      const before = await service(id);
      expect(before.eligible).toBe(false);
      expect(before.reasons).toContainEqual(expect.objectContaining(gap));
      expect((await read(providerId)).policy?.overageControl).toEqual([
        expect.objectContaining({ accountId: id, gaps: named, blocking: named }),
      ]);

      await publish({
        overflowInput: 1n,
        overflowCachedInput: 1n,
        overflowCacheWrite: 1n,
        overflowOutput: 1n,
      });
      await i.ok('POST', `${path}/transition`, activate);
      await i.ok('POST', `${path}/routing`, { enabled: true });
      expect((await turn(providerId, true)).policy?.overageControl).toEqual([]);
      expect(await service(id)).toMatchObject({ eligible: true, reasons: [], warnings: [] });

      // A newer rate card without it: the account is active, and the tab says why it serves nothing.
      await publish({});
      expect(await service(id)).toMatchObject({
        eligible: false,
        reasons: [expect.objectContaining(gap)],
      });
      // The engine not answering is not "no gap" either.
      target.capacity = { overageControlGaps: () => Promise.reject(new Error('down')) };
      expect((await service(id)).reasons).toContainEqual(
        expect.objectContaining({ code: 'OVERAGE_CONTROL', params: { gaps: 'UNKNOWN' } }),
      );
    } finally {
      target.capacity = answers;
    }
  });

  it('treats a usage bundle as something bought again, never renewed', async () => {
    const agreement = await approved(i);
    const { id: providerId } = await connect(agreement.id);
    const own = { providerId, warningDays: [30] };
    const code = 'BUNDLE_DOES_NOT_RENEW';
    const create = {
      displayName: unique('Account'),
      agreementId: agreement.id,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      ...own,
    };
    const refused = await i.fails(400, 'POST', '/accounts', { ...create, autoRenewal: true });
    expect(refused).toMatchObject({ code, details: { field: 'autoRenewal' } });
    const { id } = await newAccount(i, agreement.id, own);
    const path = `/accounts/${id}`;
    expect((await i.fails(400, 'PATCH', path, { autoRenewal: true })).code).toBe(code);
    await i.ok('PATCH', path, { autoRenewal: false });
    // Not by the way around over the connection either.
    const plain = await newAccount(i, agreement.id, { autoRenewal: true });
    expect((await i.fails(400, 'PATCH', `/accounts/${plain.id}`, { providerId })).code).toBe(code);
    const hybrid = await connect(agreement.id, { commercialMode: 'HYBRID' });
    const other = await newAccount(i, agreement.id, {
      providerId: hybrid.id,
      autoRenewal: true,
    });
    expect(
      await reason('PATCH', `/connections/${hybrid.id}`, { commercialMode: 'BUNDLE' }),
    ).toEqual({ code });

    await i.ok('PUT', `${path}/credential`, apiKey());
    const first = await i.ok<SupplyTermDto>('POST', `${path}/terms`, term(i, -DAY, 5 * DAY));
    await i.ok('POST', `${path}/verify`);
    await i.ok('POST', `${path}/transition`, activate);
    const next = { ...term(i, 5 * DAY, 20 * DAY) };
    expect(await reason('POST', `${path}/renewals`, next)).toEqual({ code });
    const renew = (await i.ok<SupplyAccountDto>('GET', path)).allowedActions.find(
      ({ action }) => action === 'renew',
    );
    expect(renew).toMatchObject({ allowed: false, disabledReason: { code } });
    const second = await i.ok<SupplyTermDto>('POST', `${path}/terms`, next);
    expect(second.sequence).toBe(2);
    for (const { id: termId } of [first, second])
      expect(
        i.others.expenses
          .find((entry) => entry.termId === termId)
          ?.lines.map(({ kind }) => kind)
          .filter((kind) => kind === 'PURCHASE' || kind === 'RENEWAL'),
      ).toEqual(['PURCHASE']);

    // It ends within its own warning days, so it is marked, but nobody is asked to renew it.
    await i.ok('POST', `/accounts/${other.id}/terms`, term(i, -DAY, 5 * DAY));
    const run = () => i.t.app.get(ExpiryService).run();
    await run();
    expect((await i.ok<SupplyAccountDto>('GET', path)).state).toBe('EXPIRING');
    expect(await i.t.db.supplyExpiryNotice.count({ where: { term: { accountId: id } } })).toBe(0);
    const listed = await i.ok<SupplyRenewalDto[]>(
      'GET',
      `/renewals/upcoming?days=30&supplierId=${agreement.supplierId}`,
    );
    expect(listed.map(({ accountId }) => accountId)).toEqual([other.id]);
    expect(
      await i.ok('GET', `/renewals/summary?days=30&supplierId=${agreement.supplierId}`),
    ).toMatchObject({ count: 1 });
    expect(await i.ok('GET', `/renewals/history?accountId=${id}`)).toEqual([]);
  });

  it('takes a newer version of its profile only out of service', async () => {
    const agreement = await approved(i, { approvedOrigins: [ORIGIN] });
    const { id, profile } = await connect(agreement.id, NEGOTIATED);
    expect(profile).toMatchObject({ version: 1, latestVersion: 2 });
    const next = await i.ok<SupplyConnectionDto>('PATCH', `/connections/${id}`, {
      profileVersion: 2,
    });
    expect(next).toMatchObject({ address: ORIGIN, profile: { version: 2 } });
    expect(
      (await i.fails(400, 'PATCH', `/connections/${id}`, { profileVersion: 7 })).details?.field,
    ).toBe('profileVersion');
  });

  it('says why a new account serves nothing, and where to go for each reason', async () => {
    const agreement = await newAgreement(i);
    const { id } = await newAccount(i, agreement.id);
    const { eligible, reasons, draining } = await service(id);
    expect({ eligible, draining }).toEqual({ eligible: false, draining: false });
    expect(reasons).toEqual(
      expect.arrayContaining([
        {
          code: 'AGREEMENT_NOT_APPROVED',
          remediation: 'APPROVE_AGREEMENT',
          target: { type: 'AGREEMENT', id: agreement.id },
        },
        {
          code: 'CREDENTIAL_MISSING',
          remediation: 'STORE_CREDENTIAL',
          target: { type: 'ACCOUNT', id },
        },
        { code: 'NO_CURRENT_TERM', remediation: 'RECORD_TERM', target: { type: 'ACCOUNT', id } },
        {
          code: 'NO_ACTIVE_POOL',
          remediation: 'ADD_TO_ACTIVE_POOL',
          target: { type: 'POOL', id: null },
        },
      ]),
    );
    await i.fails(404, 'GET', `/accounts/${randomUUID()}/service`);
  });

  it('asks for the second factor where something is granted, never to stop', async () => {
    const agreement = await approved(i, { overflowCap: '10' });
    const { id } = await connect(agreement.id);
    await map(id);
    const account = `${BASE}/accounts/${(await newAccount(i, agreement.id)).id}/transition`;
    const word = { evidence: 'LIVE_SMOKE_RUN', reference: 'run 3' };
    const path = `${BASE}/connections/${id}`;
    const entry = { modelId: MODEL, upstreamModel: UPSTREAM };
    type Guarded = [Parameters<SessionClient['request']>[0], string, object];
    const guarded: Guarded[] = [
      ['PATCH', path, { commercialMode: 'HYBRID' }],
      ['PATCH', path, { name: 'x', accessMethod: 'PROGRAMMATIC_CREDENTIAL' }],
      ['PATCH', path, { unknown: 1 }],
      ...['READY', 'DISABLED', 'x'].map((to): Guarded => [
        'POST',
        account,
        { to, reason: 'reviewed', attestation: word },
      ]),
      ['POST', account, { to: 'READY', reason: 'reviewed', attestation: null }],
      ['PUT', `${path}/models`, { models: [{ ...entry, enabled: true }] }],
      ['PUT', `${path}/models`, { models: [{ ...entry, enabled: 'false' }] }],
      ['PUT', `${path}/models`, { models: [{ ...entry, enabled: false }, entry] }],
      ['PUT', `${path}/models`, { models: null }],
      ...[true, 'false', 0, null].map(
        (enabled) => ['POST', `${path}/enabled`, { enabled }] as Guarded,
      ),
    ];
    const open: Guarded[] = [
      ['PATCH', path, { name: unique('Renamed') }],
      ['PUT', `${path}/models`, { models: [{ ...entry, enabled: false }] }],
      ['PUT', `${path}/models`, { models: [] }],
    ];
    const factor = await FactoredOperator.create(i.t);
    factor.outlive();
    const without = await login(i.t, await createUser(i.t, { isPlatformOperator: true }));
    for (const [session, code] of [
      [factor.session, 'SECOND_FACTOR_STEP_UP'],
      [without, 'SECOND_FACTOR_ENROLMENT_REQUIRED'],
    ] as const) {
      i.t.env.OPERATOR_SECOND_FACTOR = 'required';
      const before = await fingerprint(i.t);
      for (const [method, url, body] of guarded) {
        const res = await session.request(method, url, body);
        expect([res.statusCode, res.json().error?.code], JSON.stringify(body)).toEqual([403, code]);
      }
      expect(await fingerprint(i.t)).toEqual(before);
      for (const [method, url, body] of open)
        expect((await session.request(method, url, body)).statusCode, url).toBe(200);
    }
    // Stopping: also for an operator who has no factor yet.
    await i.t.db.gatewayProvider.update({ where: { id }, data: { enabled: true } });
    const res = await without.request('POST', `${path}/enabled`, { enabled: false });
    expect(res.statusCode).toBe(200);
  });
});
