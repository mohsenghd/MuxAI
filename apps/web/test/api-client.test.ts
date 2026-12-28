import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '@muxai/contracts';
import { ApiError, apiAllPages, apiData, apiPage, setCsrfToken, setStepUpHandler } from '../src/lib/api/client.ts';
import { z } from 'zod';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  setCsrfToken(null);
  setStepUpHandler(null);
  vi.unstubAllGlobals();
});

describe('api client', () => {
  it('keeps the provider filter on later pages and rejects repeated cursors', async () => {
    const first = () => json({ data: ['one'], nextCursor: 'cursor2' });
    const fetchMock = vi.fn().mockResolvedValueOnce(first()).mockResolvedValueOnce(json({ data: ['two'], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    const list = () => apiAllPages('/api/accounts', z.string(), { providerId: 'seller' });
    expect((await list()).data).toEqual(['one', 'two']);
    expect(fetchMock.mock.calls[1]![0]).toContain('providerId=seller&limit=100&cursor=cursor2');
    fetchMock.mockResolvedValueOnce(first()).mockResolvedValueOnce(first());
    await expect(list()).rejects.toThrow('Repeated page cursor');
  });

  it('sends credentials and the CSRF header on writes only', async () => {
    const fetchMock = vi.fn(async () => json({ data: { ok: true } }));
    vi.stubGlobal('fetch', fetchMock);
    setCsrfToken('token-1');
    const schema = z.object({ ok: z.boolean() });
    await apiData('/api/x', schema);
    await apiData('/api/x', schema, { method: 'POST', body: { a: 1 } });
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]![1].credentials).toBe('include');
    expect((calls[0]![1].headers as Record<string, string>)[CSRF_HEADER]).toBeUndefined();
    expect((calls[1]![1].headers as Record<string, string>)[CSRF_HEADER]).toBe('token-1');
    expect(calls[1]![0]).toBe('http://localhost:4000/api/x');
  });

  it('repeats a sensitive action once after the second factor, and not when it is cancelled', async () => {
    const refused = () => json({ error: { code: 'SECOND_FACTOR_STEP_UP', message: 'code needed' } }, 403);
    const fetchMock = vi.fn().mockResolvedValueOnce(refused()).mockResolvedValueOnce(json({ data: { ok: true } }));
    vi.stubGlobal('fetch', fetchMock);
    setCsrfToken('t');
    setStepUpHandler(async () => true);
    await apiData('/api/x', z.object({ ok: z.boolean() }), { method: 'POST', body: { idempotencyKey: 'k' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1].body).toBe(fetchMock.mock.calls[0]![1].body);

    fetchMock.mockReset().mockImplementation(async () => refused());
    setStepUpHandler(async () => false);
    await expect(apiData('/api/x', z.unknown(), { method: 'POST' })).rejects.toMatchObject({ code: 'SECOND_FACTOR_STEP_UP' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('turns the error envelope into a typed error', async () => {
    vi.stubGlobal('fetch', async () => json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403));
    await expect(apiData('/api/x', z.unknown())).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('reports an unreachable server and a response outside the contract', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    await expect(apiData('/api/x', z.unknown())).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    vi.stubGlobal('fetch', async () => json({ data: [{ n: 'not a number' }], nextCursor: null }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(apiPage('/api/x', z.object({ n: z.number() }))).rejects.toBeInstanceOf(ApiError);
  });
});
