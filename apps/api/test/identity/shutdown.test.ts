// Closing the process while event handlers still work on the database.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { EVENT_BUS, JOB_REGISTRY, type DomainEvent, type EventBus, type JobRegistry } from '@muxai/contracts';
import { startTestApp } from './helpers.ts';

const event = (): DomainEvent => ({
  type: 'provider.low_balance',
  providerId: randomUUID(),
  providerName: 'shutdown',
  occurredAt: new Date().toISOString(),
});

it('lets started event handlers finish before the database connection closes', async () => {
  const t = await startTestApp();
  const bus = t.app.get<EventBus>(EVENT_BUS);
  let finished = 0;
  bus.subscribe('provider.low_balance', async () => {
    await t.db.$queryRaw`SELECT pg_sleep(0.05)::text`;
    await t.db.user.count();
    finished += 1;
  });
  // More than the pool has connections, so that some of them wait for one during the shutdown.
  for (let i = 0; i < 60; i += 1) bus.publish(event());
  await t.app.close();
  expect(finished).toBe(60);
});

it('lets a running job finish, with the event it publishes at the end', async () => {
  const worker = await startTestApp({ role: 'worker' });
  const bus = worker.app.get<EventBus>(EVENT_BUS);
  const jobs = worker.app.get<JobRegistry>(JOB_REGISTRY);
  const name = `test.shutdown-${randomUUID()}`;
  const steps: string[] = [];
  let started = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  bus.subscribe('provider.low_balance', async () => {
    await worker.db.user.count();
    steps.push('event');
  });
  jobs.register(name, async () => {
    started();
    await sleep(500);
    await worker.db.user.count();
    steps.push('job');
    bus.publish(event());
  });
  await jobs.enqueue(name, { workspaceId: null, payload: {} });
  await running;
  await worker.app.close();
  expect(steps).toEqual(['job', 'event']);
});
