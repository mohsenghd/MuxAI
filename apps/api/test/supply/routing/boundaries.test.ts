// The gateway without some or all supply ports, and in LIVE mode.
import { describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '@muxai/gateway';
import { ADAPTERS } from '../../../src/domains/gateway/adapters.provider.ts';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { MODEL, startSupply, type Supply } from './harness.ts';

const using = async (
  options: Parameters<typeof startSupply>[0],
  test: (s: Supply) => Promise<void>,
): Promise<void> => {
  const s = await startSupply(options);
  try {
    await s.reset();
    await test(s);
  } finally {
    await s.close();
  }
};

describe('missing ports', () => {
  it.each(['directory', 'capacity', 'cost'] as const)(
    'without the %s port capacity is not used and metered supply works',
    async (port) => {
      await using({ without: [port] }, async (s) => {
        await s.members({ a: {} });
        const refused = await s.h.chat({ model: MODEL });
        expect(refused.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
        expect(s.h.billing.settled).toEqual([]);
        expect(s.h.billing.released).toHaveLength(s.h.billing.authorized.length);
        expect((await s.control.state()).accounts[0]?.accepted).toBe(0);
        expect((await s.h.chat({ model: 'muxai-demo-small' })).statusCode).toBe(200);
      });
    },
  );
});

describe('synthetic catalog', () => {
  it('refuses an address outside this machine', async () => {
    const env = { MUXAI_MODE: 'demo', SYNTHETIC_SUPPLIER_URL: 'https://supplier.example' };
    const service = new SyntheticCatalogService(env as never, {} as never);
    await expect(service.ensure()).rejects.toThrow('on this machine');
  });
});

describe('live mode', () => {
  it('has no synthetic adapter, no synthetic catalog and no way to serve one', async () => {
    await using({ mode: 'live' }, async (s) => {
      expect(s.h.app.get<AdapterRegistry>(ADAPTERS).has('synthetic_subscription')).toBe(false);
      await expect(s.h.app.get(SyntheticCatalogService).ensure()).rejects.toThrow('live mode');
      expect((await s.h.chat({ model: MODEL })).statusCode).toBe(404);
      expect((await s.control.state()).accounts).toEqual([]);
    });
  });
});
