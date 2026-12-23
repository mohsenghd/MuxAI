// The transaction limits of createPrismaClient, on a pool with a single connection.
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { loadEnv } from '@muxai/config';
import { createPrismaClient } from '@muxai/database';

describe('transaction defaults', () => {
  const db = createPrismaClient({ connectionString: loadEnv().DATABASE_URL, max: 1 });
  const hold = (seconds: number, options?: { maxWait?: number; timeout?: number }) =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(${seconds}::float8)`;
      await tx.$queryRaw`SELECT 1`; // an expired transaction refuses this one
      return 'done';
    }, options);
  afterAll(() => db.$disconnect());

  it('waits longer than 2 s for a connection, in both forms, unless the call says otherwise', async () => {
    const holder = hold(3);
    await delay(100);
    const [interactive, batch, impatient] = await Promise.allSettled([
      hold(0),
      db.$transaction([db.$queryRaw`SELECT 1`]),
      hold(0, { maxWait: 300 }),
    ]);
    expect(await holder).toBe('done');
    expect(interactive).toMatchObject({ status: 'fulfilled', value: 'done' });
    expect(batch.status).toBe('fulfilled');
    expect(impatient).toMatchObject({ status: 'rejected', reason: { code: 'P2028' } });
  });

  it('runs longer than 5 s, unless the call says otherwise', async () => {
    expect(await hold(5.5)).toBe('done');
    await expect(hold(1, { timeout: 300 })).rejects.toMatchObject({ code: 'P2028' });
  });
});
