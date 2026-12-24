import { describe, expect, it } from 'vitest';
import { parseMoonshotUsersMeBalance } from '../../../src/supply/parsers/moonshot-balance.ts';
import { diagnoseRefusedKey, refusedInteractiveKey } from '../../../src/supply/parsers/region.ts';
import { KIMI_PROFILES } from '../../../src/supply/profiles/kimi.ts';
import { chunk, usageChunk } from '../../mock-upstream.ts';
import { fixture, wireContract } from '../wire.ts';

const AT = '2026-12-24T00:00:00.000Z';
const completion = JSON.parse(fixture('kimi', 'completion.json')) as Record<string, unknown>;
const profile = KIMI_PROFILES.find((p) => p.id === 'moonshot-api')!;
const code = KIMI_PROFILES.find((p) => p.id === 'kimi-code')!;
const lines = (raw: string) => {
  const parsed = parseMoonshotUsersMeBalance(raw, AT);
  return parsed.supported ? parsed.value : parsed.reason;
};
const answer = (data: string) => `{"code":0,"data":${data},"scode":"0x0","status":true}`;

describe('Kimi balance', () => {
  it('takes the digits from the text of the answer', () => {
    expect(lines(fixture('kimi', 'balance.json'))).toEqual({
      source: 'supplier',
      reportedAt: AT,
      available: true,
      balances: [{ currency: 'USD', total: '49.58894', granted: '46.58893', toppedUp: '3.00001' }],
    });
    // More digits than a float holds, and a trailing zero.
    expect(
      lines(
        answer(
          '{"available_balance":12345678.123456789012,"voucher_balance":1.50,"cash_balance":-2.10}',
        ),
      ),
    ).toMatchObject({
      balances: [{ total: '12345678.123456789012', granted: '1.50', toppedUp: '-2.10' }],
    });
  });

  it.each(['0', '0.000', '-0.5'])('is not available at %s', (total) => {
    expect(lines(answer(`{"available_balance":${total}}`))).toMatchObject({
      available: false,
      balances: [{ total, granted: null, toppedUp: null }],
    });
  });

  it.each([
    ['no body', ''],
    ['an error answer', '{"error":{"message":"x"}}'],
    ['a code other than 0', '{"code":7,"data":{"available_balance":1},"status":true}'],
    ['a refused status', '{"code":0,"data":{"available_balance":1},"status":false}'],
    ['a missing balance', answer('{}')],
    ['a string amount', answer('{"available_balance":"1.00"}')],
    ['an exponent', answer('{"available_balance":1e3}')],
  ])('reports %s as malformed', (_, raw) => {
    expect(lines(raw)).toBe('malformed_response');
  });
});

describe('Kimi products', () => {
  it('refuses a Kimi Code key and never routes the product', () => {
    expect(refusedInteractiveKey(profile, 'sk-kimi-fake')?.status).toBe('PRODUCT_NOT_PERMITTED');
    expect(refusedInteractiveKey(profile, 'sk-fake')).toBeNull();
    expect(code).toMatchObject({
      commercialUse: 'INTERACTIVE_ONLY',
      commercialModes: [],
      balance: null,
    });
    expect(profile.regions.flatMap((r) => r.baseUrls).join()).not.toContain('/coding');
  });

  it('says that a refused key may be of the other platform', () => {
    expect(diagnoseRefusedKey(profile).status).toBe('INVALID_SECRET_OR_REGION');
    expect(profile.quota).toBeNull();
    expect(profile.balance?.free).toBe(true);
    expect(profile.sources.some((source) => source.url.includes('/pricing/'))).toBe(true);
  });
});

wireContract({
  profile,
  completion,
  usage: { inputTokens: 50, cachedInputTokens: 40, cacheWriteTokens: 10, outputTokens: 20 },
  lastSteps: (usage) => [chunk({}, 'stop'), usageChunk(usage as Record<string, unknown>)],
  rateLimit: {
    error: { message: 'Organization-level RPM limit reached', type: 'rate_limit_reached_error' },
  },
});
