import { describe, expect, it } from 'vitest';
import { diagnoseRefusedKey, refusedInteractiveKey } from '../../../src/supply/parsers/region.ts';
import { QWEN_PROFILES } from '../../../src/supply/profiles/qwen.ts';
import { chunk, usageChunk } from '../../mock-upstream.ts';
import { fixture, wireContract } from '../wire.ts';

const completion = JSON.parse(fixture('qwen', 'completion.json')) as Record<string, unknown>;
const invalidKey = JSON.parse(fixture('qwen', 'invalid-key.json')) as { error: { code: string } };
const [api, ...plans] = QWEN_PROFILES;

describe('Qwen regions and products', () => {
  it('gives every region its own addresses, so a key is never tried elsewhere', () => {
    const hosts = api!.regions.map((region) => region.baseUrls[0]);
    for (const region of api!.regions) expect(region.baseUrls[0]).toContain(`.${region.id}.maas.`);
    expect(new Set(hosts).size).toBe(hosts.length);
    const all = api!.regions.flatMap((region) => region.baseUrls);
    expect(new Set(all).size).toBe(all.length);
    expect(all.every((url) => url.startsWith('https://'))).toBe(true);
  });

  it('diagnoses a mismatched region and does nothing else', () => {
    const rule = api!.errors.rules.find((r) => r.status === 401);
    expect(invalidKey.error.code).toBe('invalid_api_key');
    expect(rule?.check).toBe('INVALID_SECRET_OR_REGION');
    expect(diagnoseRefusedKey(api!)).toMatchObject({
      status: 'INVALID_SECRET_OR_REGION',
      detail: expect.stringContaining('region'),
    });
  });

  it('refuses a plan key unsent and lets a pay-as-you-go key through', () => {
    expect(refusedInteractiveKey(api!, ' sk-sp-fake')?.status).toBe('PRODUCT_NOT_PERMITTED');
    expect(refusedInteractiveKey(api!, 'sk-fake')).toBeNull();
    // A rule of the seller's profile, not of the model family.
    expect(refusedInteractiveKey({ ...api!, refusedKeyPrefixes: [] }, 'sk-sp-fake')).toBeNull();
  });

  it('never routes the interactive plans and keeps their addresses apart', () => {
    expect(plans.map((plan) => plan.id)).toEqual(['alibaba-token-plan', 'alibaba-coding-plan']);
    const commercial = api!.regions.flatMap((region) => region.baseUrls);
    for (const plan of plans) {
      expect(plan).toMatchObject({
        commercialUse: 'INTERACTIVE_ONLY',
        commercialModes: [],
        connectionCheck: null,
      });
      for (const url of plan.regions.flatMap((region) => region.baseUrls))
        expect(commercial).not.toContain(url);
    }
  });
});

wireContract({
  profile: api!,
  completion,
  usage: { inputTokens: 971, cachedInputTokens: 2048, outputTokens: 104 },
  lastSteps: (usage) => [chunk({}, 'stop'), usageChunk(usage as Record<string, unknown>)],
  rateLimit: {
    error: {
      message: 'Requests rate limit exceeded',
      type: 'limit_requests',
      code: 'Throttling.RateQuota',
    },
  },
});
