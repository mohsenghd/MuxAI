// Providers and the two things they must not hold: a product limited to interactive use, and a key
// that the supply inventory holds (the port it asks). Every adapter is replaced: nothing is sent.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CREDENTIAL_PORT,
  type ProviderAdapter,
  type ProviderCredentialPort,
  type ProviderDto,
  type ProviderKind,
} from '@muxai/contracts';
import { ADAPTERS } from '../../src/domains/gateway/adapters.provider.ts';
import { ProviderHealthService } from '../../src/domains/gateway/admin/provider-health.service.ts';
import { CatalogService } from '../../src/domains/gateway/catalog.service.ts';
import { CREDENTIAL_VAULT } from '../../src/domains/gateway/tokens.ts';
import type { CredentialVault } from '../../src/domains/gateway/credential-vault.ts';
import { API_KEY, startHarness, type Harness } from './harness.ts';

const ORDINARY = 'http://127.0.0.1:4119/v1';
const PLANS: [ProviderKind, string][] = [
  ['zai', 'https://api.z.ai/api/coding/paas/v4'],
  ['openai_compatible', 'https://api.z.ai/api/coding/paas/v4'],
  ['anthropic', 'https://api.z.ai/api/anthropic'],
  ['openai_compatible', 'https://api.kimi.com/coding/v1'],
  ['qwen', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
];
let h: Harness;
let vault: CredentialVault;
const called = vi.fn();

beforeAll(async () => {
  h = await startHarness();
  vault = h.app.get(CREDENTIAL_VAULT);
  const adapters = h.app.get<Map<ProviderKind, ProviderAdapter>>(ADAPTERS);
  for (const kind of adapters.keys())
    adapters.set(kind, {
      kind,
      chat: (...args: unknown[]) => {
        called(...args);
        throw new Error('called');
      },
      healthCheck: (...args: unknown[]) => {
        called(...args);
        return Promise.resolve({ ok: true, latencyMs: 1 });
      },
    } as unknown as ProviderAdapter);
});
afterAll(() => h.app.close());
beforeEach(() => {
  called.mockClear();
});

const call = async (method: 'POST' | 'PATCH' | 'PUT', path: string, payload: object) => {
  const res = await h.app.inject({
    method,
    url: `/api/admin/providers${path}`,
    headers: { cookie: 'session=operator' },
    payload,
  });
  const body = res.json<{ data: ProviderDto; error?: { code: string } }>();
  return { status: res.statusCode, data: body.data, code: body.error?.code, text: res.payload };
};
let sequence = 0;
/** A row as it may exist from before the rule. */
async function row(
  kind: string,
  baseUrl: string,
  { apiKey = 'an-ordinary-key', enabled = true, field = 'apiKey' } = {},
) {
  const { id } = await h.prisma.gatewayProvider.create({
    data: { kind, name: `plan ${(sequence += 1)}`, baseUrl, enabled },
  });
  return h.prisma.gatewayProvider.update({
    where: { id },
    data: {
      encryptedCredentials: new Uint8Array(vault.seal(id, { [field]: apiKey })),
      credentialHints: { [field]: null },
    },
  });
}

describe('the address of a plan for people', () => {
  it.each(PLANS)(
    'is refused for %s at %s: new, edited, given a key or enabled',
    async (kind, at) => {
      const refused = { status: 400, code: 'INTERACTIVE_PLAN_ADDRESS' };
      expect(await call('POST', '', { kind, name: 'plan', baseUrl: at })).toMatchObject(refused);
      // The same origin, so the stored key would stay.
      const ordinary = await row(kind, new URL(at).origin + '/other', { enabled: false });
      expect(await call('PATCH', `/${ordinary.id}`, { baseUrl: at })).toMatchObject(refused);
      expect(
        await h.prisma.gatewayProvider.findUniqueOrThrow({ where: { id: ordinary.id } }),
      ).toEqual(ordinary);

      const old = await row(kind, at, { enabled: false });
      expect(await call('PATCH', `/${old.id}`, { enabled: true })).toMatchObject(refused);
      expect(
        await call('PUT', `/${old.id}/credentials`, { credentials: { apiKey: 'another' } }),
      ).toMatchObject(refused);
      expect(await h.prisma.gatewayProvider.findUniqueOrThrow({ where: { id: old.id } })).toEqual(
        old,
      );
    },
  );

  it('can always be stopped and left for an ordinary one', async () => {
    const old = await row('zai', PLANS[0]![1]);
    const stopped = await call('PATCH', `/${old.id}`, { enabled: false });
    expect(stopped).toMatchObject({ status: 200, data: { enabled: false } });
    expect(await call('PATCH', `/${old.id}`, { baseUrl: ORDINARY })).toMatchObject({
      status: 200,
      data: { credentials: { configured: false } },
    });
  });

  it.each([
    ['its address', 'https://api.z.ai/api/coding/paas/v4', 'an-ordinary-key'],
    ['its key', 'https://api.moonshot.ai/v1', 'sk-kimi-fake'],
    ['nothing: the control', 'https://api.moonshot.ai/v1', 'an-ordinary-key'],
  ])('a row from before the rule does not serve because of %s', async (_, baseUrl, apiKey) => {
    const control = _.startsWith('nothing');
    const provider = await row('openai_compatible', baseUrl, { apiKey });
    const modelId = `plan-model-${(sequence += 1)}`;
    await h.prisma.aiModel.create({
      data: {
        id: modelId,
        displayName: modelId,
        enabled: true,
        capabilities: { streaming: true },
        maxOutputTokens: 100,
        routes: { create: { providerId: provider.id, upstreamModel: 'm', enabled: true } },
      },
    });
    const [route] = (await h.app.get(CatalogService).findModel(modelId))!.routes;
    expect(route!.enabled && route!.configured).toBe(control);
    const chat = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${API_KEY}` },
      payload: { model: modelId, messages: [{ role: 'user', content: 'Hello' }] },
    });
    if (control) {
      expect(chat.statusCode).not.toBe(503);
      expect(called).toHaveBeenCalled();
      return;
    }
    expect(chat.statusCode, chat.body).toBe(503);
    expect(chat.body).not.toContain('api.');
    expect(await h.app.get(ProviderHealthService).check(provider)).toBeNull();
    expect(called).not.toHaveBeenCalled();
  });
});

it('refuses the key of a plan for people at the address of its seller, whatever the kind', async () => {
  for (const [address, apiKey] of [
    ['https://api.moonshot.ai/v1', 'sk-kimi-fake'],
    ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', ' sk-sp-fake'],
  ] as const) {
    const provider = await row('openai_compatible', address, { enabled: false });
    const res = await call('PUT', `/${provider.id}/credentials`, { credentials: { apiKey } });
    expect(res).toMatchObject({ status: 400, code: 'INTERACTIVE_PLAN_KEY' });
    expect(res.text).not.toContain(apiKey.trim());
    expect(
      await h.prisma.gatewayProvider.findUniqueOrThrow({ where: { id: provider.id } }),
    ).toEqual(provider);
  }
});

describe('the port the supply inventory asks', () => {
  const port = () => h.app.get<ProviderCredentialPort>(PROVIDER_CREDENTIAL_PORT);

  it('knows the stored key of every provider, in every field, enabled or not', async () => {
    await row('openai_compatible', ORDINARY, { apiKey: ' key-one\n', enabled: false });
    await row('bedrock', ORDINARY, { apiKey: 'key-two', field: 'secretAccessKey' });
    for (const key of ['key-one', '\tkey-one ', 'key-two', '\ufeffkey-two'])
      expect(await port().credentialInProviders({ token: key }), key).toBe(true);
    expect(await port().credentialInProviders({ a: 'other', b: 'key-two' })).toBe(true);
    expect(await port().credentialInProviders({})).toBe(false);
    for (const none of [' ', 'key', 'KEY-ONE'])
      expect(await port().credentialInProviders({ apiKey: none })).toBe(false);
  });

  it('compares a service account by its private key, not by the text of its file', async () => {
    const file = (key: string) => ({ client_email: 'a@example.test', private_key: key });
    const apiKey = JSON.stringify(file('FAKE KEY\nLINE\n'));
    await row('vertex', ORDINARY, { apiKey, field: 'serviceAccountJson' });
    const knows = (document: object) =>
      port().credentialInProviders({ serviceAccountKey: JSON.stringify(document, null, 2) });
    expect(await knows({ private_key: 'FAKE KEY\r\nLINE', extra: 1 })).toBe(true);
    expect(await knows(file('ANOTHER KEY'))).toBe(false);
    // Values that are JSON but no key file.
    for (const none of ['null', '12', '{}'])
      expect(await port().credentialInProviders({ apiKey: none })).toBe(false);
  });

  it('reads through the given transaction, and does not wait for a locked row', async () => {
    const provider = await row('openai_compatible', ORDINARY, { apiKey: 'key-locked' });
    await h.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM gateway_providers WHERE id = ${provider.id} FOR UPDATE`;
      await tx.gatewayProvider.delete({ where: { id: provider.id } });
      const ask = { apiKey: 'key-locked' };
      expect(await port().credentialInProviders(ask, { transaction: tx })).toBe(false);
      expect(await port().credentialInProviders(ask)).toBe(true);
    });
  });

  it('does not say no when a stored key cannot be read', async () => {
    const provider = await row('openai_compatible', ORDINARY);
    await h.prisma.gatewayProvider.update({
      where: { id: provider.id },
      data: { encryptedCredentials: new Uint8Array(vault.seal('another', { apiKey: 'x' })) },
    });
    const failure = port().credentialInProviders({ apiKey: 'key-unknown' });
    await expect(failure).rejects.toMatchObject({ code: 'PROVIDER_CREDENTIALS_UNREADABLE' });
    await expect(failure).rejects.not.toThrow(provider.id);
    await h.prisma.gatewayProvider.delete({ where: { id: provider.id } });
  });
});
