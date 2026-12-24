// The balance read outside a customer request, against a local mock.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVendorBalance } from '../../src/index.ts';
import { startMockUpstream } from '../mock-upstream.ts';
import type { MockUpstream } from '../mock-upstream.ts';
import { fixture } from './wire.ts';

const KEY = 'fake-key-not-a-secret';
let mock: MockUpstream;
beforeAll(async () => {
  mock = await startMockUpstream();
});
afterAll(() => mock.close());
const lookup = vi.fn(() => Promise.reject(new Error('looked up')));
beforeEach(() => {
  lookup.mockClear();
});

describe('balance of a metered provider', () => {
  const read = (kind: string, more: object = {}, mode: 'demo' | 'live' = 'demo') =>
    readVendorBalance({ kind, baseUrl: mock.baseUrl, apiKey: KEY, ...more }, { mode, lookup });

  it.each([
    ['deepseek', '/user/balance', { currency: 'CNY', total: '110.00' }],
    ['moonshot', '/users/me/balance', { currency: 'USD', total: '49.58894' }],
  ])('%s: the amounts exactly as sent', async (kind, path, line) => {
    mock.enqueue({
      json: JSON.parse(fixture(kind === 'deepseek' ? kind : 'kimi', 'balance.json')),
    });
    // The mock is on 127.0.0.1, so no name is looked up.
    expect(await read(kind)).toMatchObject({
      ok: true,
      report: {
        source: 'supplier',
        balances: expect.arrayContaining([expect.objectContaining(line)]),
      },
    });
    const sent = mock.requests.at(-1)!;
    expect(sent.method).toBe('GET');
    expect(sent.path.endsWith(path)).toBe(true);
    expect(sent.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('says why there is none', async () => {
    const answered = async (status: number, json: unknown) => {
      mock.enqueue({ status, json });
      return read('deepseek');
    };
    expect(await answered(401, { error: { message: KEY } })).toEqual({
      ok: false,
      reason: 'REFUSED_BY_SUPPLIER',
    });
    expect(await answered(503, {})).toMatchObject({ reason: 'UNAVAILABLE' });
    expect(await answered(200, { surprise: true })).toMatchObject({ reason: 'UNREADABLE_ANSWER' });
  });

  it('sends nothing where it may not', async () => {
    const before = mock.requests.length;
    expect(await read('zai')).toMatchObject({ reason: 'NOT_DOCUMENTED' });
    expect(await read('openai')).toMatchObject({ reason: 'NOT_DOCUMENTED' });
    expect(await read('deepseek', { apiKey: null })).toMatchObject({ reason: 'NOT_CONFIGURED' });
    const vendor = { baseUrl: 'https://api.deepseek.com' };
    expect(await read('deepseek', vendor)).toMatchObject({ reason: 'NOT_CALLED_IN_DEMO_MODE' });
    const elsewhere = { baseUrl: 'https://proxy.test' };
    expect(await read('deepseek', elsewhere, 'live')).toMatchObject({
      reason: 'ADDRESS_NOT_DOCUMENTED',
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(mock.requests).toHaveLength(before);
  });
});
