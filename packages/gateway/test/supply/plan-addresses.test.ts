// Products that a seller limits to a person's own interactive use have no way in as an ordinary
// provider: neither by their address nor by their key, whatever kind the provider is.
import type { UpstreamContext } from '@muxai/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  allowsBaseUrl,
  connectionRefused,
  createAnthropicAdapter,
  createOpenAiCompatibleAdapter,
  hostLabelsOf,
  isInteractivePlanAddress,
  isInteractivePlanKey,
  resolveBaseUrl,
  supplierProfiles,
} from '../../src/index.ts';
import { drain, request } from '../helpers.ts';

const profiles = supplierProfiles('live');
const addresses = (interactive: boolean): string[] =>
  profiles
    .filter(({ commercialUse }) => (commercialUse === 'INTERACTIVE_ONLY') === interactive)
    .flatMap(({ regions }) => regions.flatMap(({ baseUrls }) => baseUrls))
    .map((address) => address.replaceAll(/\{\w+\}/g, 'ws-1'));

describe('the address of a plan for people', () => {
  it('is every address of an interactive product and none of a commercial one', () => {
    expect(addresses(true).length).toBeGreaterThan(8);
    expect(addresses(true).filter((address) => !isInteractivePlanAddress(address))).toEqual([]);
    expect(addresses(false).length).toBeGreaterThan(8);
    expect(addresses(false).filter(isInteractivePlanAddress)).toEqual([]);
  });

  it.each([
    'https://api.z.ai/api/coding/paas/v4/',
    'https://api.z.ai/api/coding/paas/v4/chat/completions',
    'https://API.Z.AI/api/Coding/paas/v4',
    'https://api.z.ai./api/coding/paas/v4',
    'https://api.z.ai:8443/api/coding/paas/v4',
    'https://api.z.ai//api//coding/paas/v4',
    'https://api.z.ai/api/%63oding/paas/v4',
    'https://api.z.ai/api/paas/v4/../../coding/paas/v4',
    'https://api.z.ai/api/anthropic/v1',
    // Nothing else is known at these hosts.
    'https://api.kimi.com',
    'https://api.kimi.com/v1',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
  ])('is recognised as %s', (address) => expect(isInteractivePlanAddress(address)).toBe(true));

  it.each([
    'https://api.z.ai/api/paas/v4',
    'https://api.z.ai/api/coding-notes',
    'https://api.moonshot.ai/v1',
    'https://api.moonshot.ai/anthropic',
    'https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://api.kimi.com.example.test/coding/v1',
    'https://gateway.example.test/api/coding/paas/v4',
    'http://127.0.0.1:4500/api/anthropic',
    'not an address',
  ])('is not %s', (address) => expect(isInteractivePlanAddress(address)).toBe(false));

  it('does not pass as a workspace of the commercial product', () => {
    const profile = profiles.find(({ id }) => id === 'alibaba-model-studio-api')!;
    const { id, baseUrls } = profile.regions.find((region) => region.id === 'cn-beijing')!;
    const template = baseUrls.find((address) => hostLabelsOf(address).length > 0)!;
    const address = template.replace('{WorkspaceId}', 'token-plan');
    expect(resolveBaseUrl(profile, id, { WorkspaceId: 'token-plan' })).toEqual({
      ok: false,
      reason: 'invalid_host_label',
    });
    expect(allowsBaseUrl(profile, id, address)).toBe(false);
    expect(allowsBaseUrl(profile, id, template.replace('{WorkspaceId}', 'ws-1'))).toBe(true);
  });

  it('is not opened by an agreement that names its host', () => {
    const origin = 'https://api.kimi.com';
    const profile = {
      ...profiles.find(({ id }) => id === 'moonshot-api')!,
      channel: 'NEGOTIATED_CAPACITY' as const,
      regions: [],
    };
    const agreement = { status: 'APPROVED' as const, approvedOrigins: [origin] };
    expect(connectionRefused({ profile, region: null, baseUrl: origin }, agreement)).toBe(true);
  });

  it('is never called, also not through an option of the provider', async () => {
    // A name that is looked up is the first thing that would leave.
    const lookup = vi.fn(() => Promise.reject(new Error('looked up')));
    const ctx = (baseUrl: string, options = {}): UpstreamContext => ({
      providerId: 'p',
      routeId: 'r',
      baseUrl,
      upstreamModel: 'm',
      credentials: { apiKey: 'fake' },
      options,
      timeoutMs: 2_000,
      requestId: 'req',
    });
    const openAi = createOpenAiCompatibleAdapter({ mode: 'live', lookup });
    const anthropic = createAnthropicAdapter({ mode: 'live', lookup });
    for (const [adapter, address] of [
      [openAi, 'https://api.z.ai/api/coding/paas/v4'],
      [anthropic, 'https://api.z.ai/api/anthropic'],
    ] as const) {
      const events = await drain(adapter.chat(request(), ctx(address)));
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        error: { code: 'provider_not_configured', reachedProvider: false },
      });
      expect(await adapter.healthCheck(ctx(address))).toMatchObject({ ok: false });
    }
    const healthPath = '/api/coding/paas/v4/models';
    expect(await openAi.healthCheck(ctx('https://api.z.ai', { healthPath }))).toMatchObject({
      ok: false,
    });
    expect(lookup).not.toHaveBeenCalled();
    // The seller's ordinary address gets as far as the name.
    await drain(openAi.chat(request(), ctx('https://api.z.ai/api/paas/v4')));
    expect(lookup).toHaveBeenCalled();
  });
});

describe('the key of a plan for people', () => {
  const at = (baseUrl: string) => ({ kind: 'openai_compatible', baseUrl });

  it.each([
    ['sk-kimi-fake', 'https://api.moonshot.ai/v1'],
    ['sk-kimi-fake', 'https://api.kimi.com/coding/v1'],
    ['sk-sp-fake', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
    ['sk-sp-fake', 'https://dashscope.aliyuncs.com/api/v2'],
    ['sk-sp-fake', 'https://ws-1.eu-central-1.maas.aliyuncs.com/compatible-mode/v1'],
    ['sk-sp-fake', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
  ])('%s is refused at %s for every kind', (key, address) => {
    for (const written of [key, ` ${key}\n`, `\ufeff${key}`])
      expect(isInteractivePlanKey(at(address), written)).toBe(true);
  });

  it('is judged by its own seller only', () => {
    expect(isInteractivePlanKey(at('https://api.moonshot.ai/v1'), 'sk-sp-fake')).toBe(false);
    expect(isInteractivePlanKey(at('https://api.moonshot.ai/v1'), 'sk-ordinary')).toBe(false);
    expect(isInteractivePlanKey(at('https://a.b.maas.aliyuncs.com/v1'), 'sk-sp-fake')).toBe(false);
    expect(isInteractivePlanKey(at('https://gateway.example.test/v1'), 'sk-sp-fake')).toBe(false);
  });
});
