// `Idempotency-Key` across API processes: two real ones, each with its own port, memory and
// connections, on one database. The same key reaches both at the same moment.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { DEMO_MODELS } from '@muxai/gateway';
import {
  chunk,
  DONE,
  startMockUpstream,
  usageChunk,
  type MockUpstream,
} from '../../../../packages/gateway/test/mock-upstream.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { ApiKeyService } from '../../src/domains/identity/api-keys/api-key.service.ts';
// Points DATABASE_URL at the private test database.
import { waitFor } from './harness.ts';
import {
  createUser,
  createWorkspaceWith,
  startTestApp,
  type TestApp,
} from '../identity/helpers.ts';

const PORTS = [4118, 4119];
const ROUNDS = 10;
const API = path.resolve(import.meta.dirname, '../..');
const OUT = 'dist-nova-processes';

let t: TestApp;
let upstream: MockUpstream;
let model: string;
let workspaceId: string;
let apiKey: string;
const processes: ChildProcess[] = [];
let output = '';

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const swc = path.join(path.dirname(require.resolve('@swc/cli/package.json')), 'bin', 'swc.js');
  const built = spawnSync(
    process.execPath,
    [swc, 'src', '-d', OUT, '--strip-leading-paths', '--quiet'],
    { cwd: API, encoding: 'utf8' },
  );
  expect(built.status, built.stderr).toBe(0);

  t = await startTestApp();
  upstream = await startMockUpstream(4116);
  const suffix = randomUUID();
  model = `m-${suffix}`;
  const provider = await t.db.gatewayProvider.create({
    data: {
      kind: 'openai_compatible',
      name: suffix,
      baseUrl: upstream.baseUrl,
      enabled: true,
      options: { requiresApiKey: false },
    },
  });
  await t.db.aiModel.create({
    data: { id: model, displayName: 'M', capabilities: { streaming: true }, enabled: true },
  });
  const route = await t.db.providerRoute.create({
    data: { modelId: model, providerId: provider.id, upstreamModel: 'x' },
  });
  await t.db.routeCostVersion.create({
    data: {
      routeId: route.id,
      ...DEMO_MODELS[0]!.landedUnitCosts,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  });
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: model, prices: DEMO_MODELS[0]!.suggestedPrices });
  await t.db.gatewayRateLimitRule.deleteMany();

  const user = await createUser(t);
  workspaceId = await createWorkspaceWith(t, user);
  const admin: SessionPrincipal = {
    kind: 'session',
    userId: user.userId,
    sessionId: 'test',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  const payments = t.app.get(PaymentsService);
  const payment = await payments.create(admin, { purpose: 'TOPUP', amountToman: '3000000' });
  await payments.submit(admin, payment.id, `ref-${randomUUID()}`);
  await payments.approve({ ...admin, isPlatformOperator: true }, payment.id);
  apiKey = (await t.app.get(ApiKeyService).create(workspaceId, admin, { name: 'k' })).secret;

  for (const port of PORTS) {
    const child = spawn(process.execPath, [`${OUT}/main.js`], {
      cwd: API,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        API_PORT: String(port),
        API_HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (data: Buffer): void => {
      output = (output + data.toString()).slice(-4_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    processes.push(child);
  }
  for (const [index, port] of PORTS.entries()) {
    await waitFor(async () => {
      const { exitCode } = processes[index]!;
      if (exitCode !== null) throw new Error(`the API on ${port} exited ${exitCode}: ${output}`);
      const ready = await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null);
      return ready?.status === 200;
    }, 60_000);
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(
    processes.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null) return resolve(null);
          child.once('exit', resolve);
          child.kill();
        }),
    ),
  );
  await upstream?.close();
  await t?.app.close();
  await rm(path.join(API, OUT), { recursive: true, force: true });
});

const send = (port: number, key: string) =>
  fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify({
      model,
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });

it('runs and charges a request once when both processes get its key at the same time', async () => {
  expect(new Set(processes.map(({ pid }) => pid)).size).toBe(2);
  for (let round = 0; round < ROUNDS; round += 1) {
    const key = randomUUID();
    const before = upstream.requests.length;
    // Two answers: a second dispatch would succeed, and be seen.
    for (let i = 0; i < 2; i += 1) {
      upstream.enqueue({
        steps: [
          { waitMs: 150 },
          chunk({ content: 'Hi' }),
          chunk({}, 'stop'),
          usageChunk({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
          DONE,
        ],
      });
    }
    const answers = await Promise.all(PORTS.map((port) => send(port, key)));
    const statuses = answers.map(({ status }) => status);
    expect([...statuses].sort(), output).toEqual([200, 409]);
    const winner = statuses.indexOf(200);
    const requestId = answers[winner]!.headers.get('x-request-id')!;
    const refusal = (await answers[1 - winner]!.json()) as { error: { code: string } };
    expect(refusal.error.code).toBe('idempotency_request_in_progress');
    expect(answers[1 - winner]!.headers.get('x-muxai-original-request-id')).toBe(requestId);
    await answers[winner]!.text();

    expect(upstream.requests.length - before).toBe(1);
    const records = await t.db.usageRecord.findMany({ where: { workspaceId } });
    expect(records).toHaveLength(round + 1);
    const record = records.find((row) => row.requestId === requestId);
    expect(record?.charged).toBeGreaterThan(0n);
    expect(await t.db.gatewayAttempt.count({ where: { requestId } })).toBe(1);

    // Afterwards both processes know how it ended.
    for (const port of PORTS) {
      const again = await send(port, key);
      expect(again.status).toBe(409);
      expect(again.headers.get('x-muxai-original-charge-nano-usd')).toBe(String(record?.charged));
      await again.text();
    }
    expect(upstream.requests.length - before).toBe(1);
    // The unused answer must not wait for the next round.
    upstream.discard();
  }
  const reservations = await t.db.reservation.findMany({ where: { workspaceId } });
  expect(reservations.map(({ status }) => status)).toEqual(
    Array.from({ length: ROUNDS }, () => 'SETTLED'),
  );
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
}, 60_000);
