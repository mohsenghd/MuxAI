// H9: the supply totals of the operator's health view and metrics endpoint. The rows are written
// directly into the private test database to put the system into a state worth alarming about.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { systemHealthSchema, systemMetricsSchema, type SystemMetrics } from '@muxai/contracts';
import { IdentityService } from '../../src/domains/supply/inventory/identity.service.ts';
// Points DATABASE_URL at the private test database.
import '../gateway/harness.ts';
import {
  createUser,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../identity/helpers.ts';

let t: TestApp;
let operator: SessionClient;
let customer: SessionClient;
const scope = `metrics-${randomUUID()}`;

beforeAll(async () => {
  t = await startTestApp();
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  customer = await login(t, await createUser(t));
});
afterAll(async () => {
  await t.db.supplyCapacityScopeState.deleteMany({ where: { scopeId: scope } });
  // Reservations are never deleted; the row is closed so that it alarms nobody else.
  await t.db.supplyCapacityReservation.updateMany({
    where: { accountId: scope },
    data: { state: 'RELEASED', closedAt: new Date() },
  });
  await t.app.close();
});

async function metrics(): Promise<SystemMetrics> {
  const res = await operator.request('GET', '/api/admin/system/metrics');
  expect(res.statusCode, res.body).toBe(200);
  return systemMetricsSchema.parse(res.json<{ data: unknown }>().data);
}

it('is for platform operators only', async () => {
  const anonymous = await t.app.inject({ method: 'GET', url: '/api/admin/system/metrics' });
  expect(anonymous.statusCode).toBe(401);
  const refused = await customer.request('GET', '/api/admin/system/metrics');
  expect(refused.statusCode).toBe(403);
});

it('reports holds, sweeper lag, incidents and reconciliation differences', async () => {
  const before = (await metrics()).supply!;
  expect(before.holds).not.toBeNull();
  expect(before.reconciliation).toMatchObject({ ledger: 0, procurement: 0, inventory: 0 });

  const now = t.clock.now().getTime();
  // Expired two minutes ago and not swept; its scope counter does not know about it.
  await t.db.supplyCapacityReservation.create({
    data: {
      requestId: randomUUID(),
      attempt: 1,
      accountId: scope,
      agreementId: scope,
      providerId: 'provider',
      routeId: 'route',
      modelId: 'model',
      workspaceId: 'workspace',
      estimate: {},
      createdAt: new Date(now - 600_000),
      expiresAt: new Date(now - 120_000),
    },
  });
  await t.db.supplyCapacityScopeState.create({
    data: { scope: 'ACCOUNT', scopeId: scope, inFlight: 3 },
  });
  const incident = await t.db.supplyIncident.create({
    data: {
      failureClass: 'TEMPORARY_UPSTREAM',
      code: 'probe_failed',
      detail: 'written by the metrics test',
      openKey: scope,
      openedAt: new Date(now),
      lastSeenAt: new Date(now),
    },
  });
  // The reconciliations are repeated at most once a minute.
  t.clock.advance(61_000);

  const after = (await metrics()).supply!;
  expect(after.holds!.held).toBe(before.holds!.held + 1);
  expect(after.inFlight).toBe(before.inFlight! + 3);
  expect(after.openIncidents).toBe(before.openIncidents! + 1);
  expect(after.sweeperLagSeconds).toBeGreaterThanOrEqual(120);
  expect(after.reconciliation.capacity).toBeGreaterThan(before.reconciliation.capacity!);
  expect(JSON.stringify(after)).not.toContain(scope);

  const health = await operator.request('GET', '/api/admin/system/health');
  expect(systemHealthSchema.parse(health.json<{ data: unknown }>().data).supply).toMatchObject({
    openIncidents: after.openIncidents,
  });
  await t.db.supplyIncident.delete({ where: { id: incident.id } });
});

it('counts accounts that are one at the supplier, and says when it cannot compare', async () => {
  const identity = t.app.get(IdentityService, { strict: false });
  const difference = {
    subject: 'accounts a, b',
    expected: 'one account per supplier key',
    actual: '2 accounts',
  };
  const check = vi.spyOn(identity, 'check').mockResolvedValueOnce([difference]);
  t.clock.advance(61_000);
  expect((await metrics()).supply!.reconciliation.inventory).toBe(1);
  // The identity key cannot be opened: never reported as zero.
  check.mockRejectedValueOnce(new Error('the identity key cannot be opened'));
  t.clock.advance(61_000);
  const { reconciliation } = (await metrics()).supply!;
  expect(reconciliation.inventory).toBeNull();
  expect(reconciliation.ledger).toBe(0);
  check.mockRestore();
});
