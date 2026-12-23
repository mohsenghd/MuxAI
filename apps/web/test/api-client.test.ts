import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '@muxai/contracts';
import { ApiError, apiData, apiPage, setCsrfToken } from '../src/lib/api/client.ts';
import { z } from 'zod';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  setCsrfToken(null);
  vi.unstubAllGlobals();
});

describe('api client', () => {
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
