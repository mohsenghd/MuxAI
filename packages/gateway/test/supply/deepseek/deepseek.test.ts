import { describe, expect, it } from 'vitest';
import { parseDeepSeekUserBalance } from '../../../src/supply/parsers/deepseek-balance.ts';
import { diagnoseRefusedKey, refusedInteractiveKey } from '../../../src/supply/parsers/region.ts';
import { normalizeDeepSeekUsage } from '../../../src/supply/parsers/usage.ts';
import { DEEPSEEK_PROFILES } from '../../../src/supply/profiles/deepseek.ts';
import { chunk } from '../../mock-upstream.ts';
import { fixture, wireContract } from '../wire.ts';

const AT = '2026-12-24T00:00:00.000Z';
const completion = JSON.parse(fixture('deepseek', 'completion.json')) as Record<string, unknown>;
const profile = DEEPSEEK_PROFILES[0]!;
const CATEGORIES = {
  inputTokens: 20,
  cachedInputTokens: 100,
  outputTokens: 30,
  reasoningTokens: 8,
};

describe('DeepSeek balance', () => {
  it('keeps every currency line and every digit as sent', () => {
    expect(parseDeepSeekUserBalance(fixture('deepseek', 'balance.json'), AT)).toEqual({
      supported: true,
      value: {
        source: 'supplier',
        reportedAt: AT,
        available: true,
        balances: [
          { currency: 'CNY', total: '110.00', granted: '10.00', toppedUp: '100.00' },
          { currency: 'USD', total: '0.000000000000000001', granted: '0.00', toppedUp: '-3.50' },
        ],
      },
    });
  });

  it.each([
    ['no body', ''],
    ['not JSON', '<html>'],
    ['no balance list', '{"is_available":true}'],
    ['an empty list, which is not a balance of zero', '{"is_available":false,"balance_infos":[]}'],
    ['a number instead of a string', '{"balance_infos":[{"currency":"USD","total_balance":1.5}]}'],
    ['a line without a total', '{"balance_infos":[{"currency":"USD"}]}'],
    [
      'two lines of one currency',
      '{"balance_infos":[{"currency":"USD","total_balance":"1"},{"currency":"USD","total_balance":"2"}]}',
    ],
  ])('reports %s as malformed', (_, raw) => {
    expect(parseDeepSeekUserBalance(raw, AT)).toEqual({
      supported: false,
      reason: 'malformed_response',
    });
  });
});

describe('DeepSeek usage and profile', () => {
  it('separates cache hits from misses', () => {
    expect(normalizeDeepSeekUsage(completion.usage)).toMatchObject(CATEGORIES);
  });

  it('claims no quota and no region, and counts the unpriced balance call as free', () => {
    expect(profile).toMatchObject({ quota: null, identity: null, commercialModes: ['METERED'] });
    expect([profile.balance?.free, profile.connectionCheck?.free]).toEqual([true, true]);
    expect(diagnoseRefusedKey(profile).status).toBe('INVALID_SECRET');
    expect(refusedInteractiveKey(profile, 'sk-sp-anything')).toBeNull();
  });
});

wireContract({
  profile,
  completion,
  usage: CATEGORIES,
  // Documented: the usage is on the last content chunk; there is no chunk of its own.
  lastSteps: (usage) => [{ data: { ...(chunk({}, 'stop') as { data: object }).data, usage } }],
  rateLimit: { error: { message: 'Rate Limit Reached', type: 'rate_limit', code: 'rate_limit' } },
});
