// Media studios with NO fakes: real gateway, demo media, real billing. The job is run directly
// (it only executes in the worker process).
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEnv, type Env } from '@muxai/config';
import {
  CLOCK,
  CSRF_HEADER,
  SESSION_COOKIE,
  type DownloadLinkDto,
  type MediaJobDto,
  type MediaModelDto,
  type StudioContextDto,
} from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { StudioMediaJobRunner } from '../../src/domains/studio/jobs/media.job.ts';
import { wavSeconds } from '../../src/domains/studio/wav.ts';
import { createUser, createWorkspaceWith, login, TestClock, type TestApp } from '../identity/helpers.ts';
import { waitFor } from './harness.ts';
import { principalOf, setUpBilling, type Billing } from './subscription.ts';

let t: TestApp;
let billing: Billing;

beforeAll(async () => {
  const env: Env = { ...loadEnv(), LOG_LEVEL: 'error' };
  if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) throw new Error('needs a muxai_test_<name> database');
  const clock = new TestClock();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  const { adapter, logger } = createHttpStack(env);
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
  await configureApp(app, env, logger);
  await app.init();
  await adapter.getInstance().ready();
  t = {
    app,
    env,
    db: app.get(PrismaService).client,
    identity: app.get(IdentityProvisioningService),
    logs: () => '',
    clock,
    routes: [],
  };
  billing = await setUpBilling(app);
});
afterAll(async () => {
  await t.app.close();
});

async function member(subscribed = true) {
  const actor = await createUser(t);
  const workspace = await createWorkspaceWith(t, actor);
  if (subscribed) await billing.subscribe(principalOf(actor.userId, workspace), actor.userId);
  const session = await login(t, actor);
  const headers = { origin: t.env.WEB_ORIGIN, [CSRF_HEADER]: session.me.csrfToken };
  const cookies = { [SESSION_COOKIE]: session.token };
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    t.app.inject({ method, url: `/api/studio${url}`, cookies, headers, ...(payload ? { payload } : {}) });
  const data = async <T>(method: 'GET' | 'POST', url: string, payload?: object): Promise<T> => {
    const res = await call(method, url, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json<{ data: T }>().data;
  };
  const run = (jobId: string) =>
    t.app.get(StudioMediaJobRunner, { strict: false }).run({ workspaceId: workspace, payload: { jobId } });
  const job = async (id: string) => (await data<MediaJobDto[]>('GET', '/media/jobs')).find((j) => j.id === id)!;
  const generate = async (input: object) => {
    const { id } = await data<MediaJobDto>('POST', '/media/jobs', input);
    await run(id);
    return job(id);
  };
  const remaining = async () => (await data<StudioContextDto>('GET', '/context')).allowance!;
  return { userId: actor.userId, workspaceId: workspace, headers, cookies, call, data, run, job, generate, remaining };
}

const image = { type: 'image', model: 'muxai-demo-image', prompt: 'a lighthouse', count: 2, size: '512x512' };
const video = { type: 'video', model: 'muxai-demo-video', prompt: 'waves', durationSeconds: 2 };
const money = (value: string) => BigInt(value.replace('.', ''));

/** A mono 16-bit 8 kHz WAV of the given length. */
function wav(seconds: number): Buffer {
  const data = Buffer.alloc(seconds * 16_000);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8_000, 24);
  head.writeUInt32LE(16_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

describe('media studios', () => {
  it('lists the capable demo models with their limits', async () => {
    const owner = await member();
    const models = await owner.data<MediaModelDto[]>('GET', '/media/models');
    expect(models.map((m) => m.id).sort()).toEqual([
      'muxai-demo-image',
      'muxai-demo-speech',
      'muxai-demo-transcribe',
      'muxai-demo-video',
    ]);
    expect(models.every((m) => m.demo)).toBe(true);
    expect(models.find((m) => m.id === 'muxai-demo-image')!.maxCount).toBe(4);
  });

  it('generates a labelled demo image, charges the allowance, and serves it only to its owner', async () => {
    const owner = await member();
    const before = await owner.remaining();
    const estimate = await owner.data<{ maxCost: string }>('POST', '/media/estimate', image);
    const done = await owner.generate(image);
    expect(done).toMatchObject({ status: 'COMPLETE', demo: true, progress: 100 });
    expect(done.files).toHaveLength(2);
    expect(done.files[0]!.name).toMatch(/^demo-image-.*\.png$/);
    expect(money(done.charged!)).toBeGreaterThan(0n);
    expect(money(done.charged!)).toBeLessThanOrEqual(money(estimate.maxCost));
    expect(money((await owner.remaining()).consumed) - money(before.consumed)).toBe(money(done.charged!));
    expect((await t.db.studioMediaJob.findFirstOrThrow({ where: { id: done.id } })).demo).toBe(true);

    const link = await owner.data<DownloadLinkDto>('GET', `/media/jobs/${done.id}/files/0?inline=1`);
    const url = new URL(link.url);
    const file = await t.app.inject({ method: 'GET', url: url.pathname + url.search, cookies: owner.cookies });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.subarray(1, 4).toString()).toBe('PNG');

    const stranger = await member();
    expect((await stranger.call('GET', `/media/jobs/${done.id}/files/0`)).statusCode).toBe(404);
    expect((await stranger.call('DELETE', `/media/jobs/${done.id}`)).statusCode).toBe(404);
    expect((await stranger.call('POST', `/media/jobs/${done.id}/cancel`)).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: url.pathname + url.search, cookies: stranger.cookies })).statusCode).toBe(404);

    expect((await owner.call('DELETE', `/media/jobs/${done.id}`)).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: url.pathname + url.search, cookies: owner.cookies })).statusCode).toBe(404);
  });

  it('runs speech, video and transcription, measuring the audio length itself', async () => {
    const owner = await member();
    expect(await owner.generate({ type: 'speech', model: 'muxai-demo-speech', text: 'hello', voice: 'demo-high' })).toMatchObject({
      status: 'COMPLETE',
      demo: true,
      files: [{ mediaType: 'audio/wav' }],
    });
    expect(await owner.generate(video)).toMatchObject({ status: 'COMPLETE', files: [{ mediaType: 'video/mp4' }] });

    const boundary = 'studio-test-boundary';
    const upload = (body: Buffer) =>
      t.app.inject({
        method: 'POST',
        url: '/api/studio/media/transcriptions?model=muxai-demo-transcribe&language=en',
        cookies: owner.cookies,
        headers: { ...owner.headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="a.wav"\r\ncontent-type: audio/wav\r\n\r\n`),
          body,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    expect((await upload(Buffer.from('not audio'))).statusCode).toBe(415);
    const queued = (await upload(wav(3))).json<{ data: MediaJobDto }>().data;
    await owner.run(queued.id);
    const done = await owner.job(queued.id);
    expect(done).toMatchObject({ status: 'COMPLETE', demo: true });
    expect(done.text).toContain('[DEMO]');
    const usage = await t.db.usageRecord.findMany({ where: { workspaceId: owner.workspaceId } });
    expect(usage).toHaveLength(3);
    expect(await t.app.get(ReconciliationService, { strict: false }).findDifferences()).toEqual([]);
  });

  it('charges nothing for a cancelled or failed generation', async () => {
    const owner = await member();
    const before = await owner.remaining();

    const queued = await owner.data<MediaJobDto>('POST', '/media/jobs', video);
    await owner.data('POST', `/media/jobs/${queued.id}/cancel`);
    await owner.run(queued.id);
    expect(await owner.job(queued.id)).toMatchObject({ status: 'CANCELLED', files: [] });

    const slow = await owner.data<MediaJobDto>('POST', '/media/jobs', { ...video, prompt: '[[demo:latency=8000]] waves' });
    const running = owner.run(slow.id);
    await waitFor(async () => (await owner.job(slow.id)).status === 'RUNNING');
    expect((await owner.call('DELETE', `/media/jobs/${slow.id}`)).statusCode).toBe(409);
    await owner.data('POST', `/media/jobs/${slow.id}/cancel`);
    await running;
    expect(await owner.job(slow.id)).toMatchObject({ status: 'CANCELLED', files: [], charged: null });

    const failed = await owner.generate({ ...image, prompt: '[[demo:error]] x' });
    expect(failed).toMatchObject({ status: 'FAILED', errorCode: 'UPSTREAM_ERROR', charged: null });

    // Nothing is charged and nothing stays held: the demo provider reports what a cancelled call
    // cost (nothing), so billing settles the hold. A provider that cannot report it leaves the hold
    // for review, which is billing's rule.
    expect(await owner.remaining()).toMatchObject({ consumed: before.consumed, reserved: before.reserved });
  });

  it('refuses bad parameters and members without a subscription before queuing anything', async () => {
    const owner = await member();
    expect((await owner.call('POST', '/media/jobs', { ...image, size: '999x999' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await owner.call('POST', '/media/jobs', { ...video, durationSeconds: 60 })).statusCode).toBeGreaterThanOrEqual(400);
    const outsider = await member(false);
    expect((await outsider.call('POST', '/media/jobs', image)).statusCode).toBe(402);
    expect(await t.db.studioMediaJob.count({ where: { workspaceId: { in: [owner.workspaceId, outsider.workspaceId] } } })).toBe(0);
  });
});

describe('lost workers and image editing', () => {
  it('shows a job whose worker died as failed, and lets it be removed', async () => {
    const owner = await member();
    const running = await owner.data<MediaJobDto>('POST', '/media/jobs', video);
    const queued = await owner.data<MediaJobDto>('POST', '/media/jobs', image);
    const fresh = await owner.data<MediaJobDto>('POST', '/media/jobs', image);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await t.db.studioMediaJob.update({ where: { id: running.id }, data: { status: 'RUNNING', updatedAt: ago(4) } });
    await t.db.studioMediaJob.update({ where: { id: queued.id }, data: { updatedAt: ago(16) } });

    expect(await owner.job(running.id)).toMatchObject({ status: 'FAILED', errorCode: 'WORKER_LOST' });
    expect(await owner.job(queued.id)).toMatchObject({ status: 'FAILED', errorCode: 'WORKER_LOST' });
    expect(await owner.job(fresh.id)).toMatchObject({ status: 'QUEUED', errorCode: null });
    // A worker that comes back late does not run it again.
    await owner.run(queued.id);
    expect(await owner.job(queued.id)).toMatchObject({ status: 'FAILED', charged: null });
    expect((await owner.call('DELETE', `/media/jobs/${running.id}`)).statusCode).toBe(200);
    expect((await owner.call('DELETE', `/media/jobs/${queued.id}`)).statusCode).toBe(200);
  });

  it('keeps a job alive while its worker beats, and does not run or bill a lost one again', async () => {
    const owner = await member();
    const timers = vi.spyOn(globalThis, 'setInterval');
    const slow = await owner.data<MediaJobDto>('POST', '/media/jobs', { ...video, prompt: '[[demo:latency=20000]] slow' });
    const running = owner.run(slow.id);
    await waitFor(async () => (await owner.job(slow.id)).status === 'RUNNING');
    const beat = timers.mock.calls.find(([, ms]) => ms === 30_000)![0] as () => void;
    timers.mockRestore();
    const touched = async () => (await t.db.studioMediaJob.findFirstOrThrow({ where: { id: slow.id } })).updatedAt.getTime();

    // Longer than the bound since the start, but the worker reported in between.
    t.clock.advance(2 * 60_000);
    beat();
    await waitFor(async () => (await touched()) >= t.clock.now().getTime() - 5_000);
    t.clock.advance(2 * 60_000);
    expect(await owner.job(slow.id)).toMatchObject({ status: 'RUNNING' });

    // The heartbeat stops.
    t.clock.advance(4 * 60_000);
    expect(await owner.job(slow.id)).toMatchObject({ status: 'FAILED', errorCode: 'WORKER_LOST' });
    const usage = () => t.db.usageRecord.count({ where: { workspaceId: owner.workspaceId } });
    const before = { usage: await usage(), allowance: await owner.remaining() };
    await owner.run(slow.id); // the queue delivers it again
    expect(await usage()).toBe(before.usage);
    expect(await owner.remaining()).toMatchObject({ consumed: before.allowance.consumed, reserved: before.allowance.reserved });

    // Removing it stops the abandoned call of this test.
    expect((await owner.call('DELETE', `/media/jobs/${slow.id}`)).statusCode).toBe(200);
    await running;
    t.clock.reset();
  });

  it.each(['stall', 'timeout'])('keeps the hold for review when a silent provider (%s) is given up on', async (behavior) => {
    const owner = await member();
    const input = { ...video, prompt: `[[demo:${behavior}]] silent` };
    const { maxCost } = await owner.data<{ maxCost: string }>('POST', '/media/estimate', input);
    const queued = await owner.data<MediaJobDto>('POST', '/media/jobs', input);
    const running = owner.run(queued.id);
    await waitFor(async () => (await owner.job(queued.id)).status === 'RUNNING');
    // The scripted delay is over by then: the provider has the request and says nothing.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await owner.data('POST', `/media/jobs/${queued.id}/cancel`);
    await running;

    expect(await owner.job(queued.id)).toMatchObject({ status: 'CANCELLED', charged: null });
    const row = await t.db.studioMediaJob.findFirstOrThrow({ where: { id: queued.id } });
    const hold = await t.db.reservation.findFirstOrThrow({ where: { requestId: row.requestId! } });
    expect(hold.status).toBe('RECONCILE');
    expect(await owner.remaining()).toMatchObject({ consumed: '0.000000000', reserved: maxCost });
  });

  it('keeps the hold for review when the route times out', async () => {
    const owner = await member();
    const input = { ...video, prompt: '[[demo:timeout]] silent' };
    const routes = await t.db.providerRoute.findMany({ where: { modelId: 'muxai-demo-video' } });
    await t.db.providerRoute.updateMany({ where: { modelId: 'muxai-demo-video' }, data: { totalTimeoutMs: 1_000 } });
    try {
      const failed = await owner.generate(input);
      expect(failed).toMatchObject({ status: 'FAILED', errorCode: 'UPSTREAM_TIMEOUT', charged: null });
      const row = await t.db.studioMediaJob.findFirstOrThrow({ where: { id: failed.id } });
      const hold = await t.db.reservation.findFirstOrThrow({ where: { requestId: row.requestId! } });
      expect(hold.status).toBe('RECONCILE');
    } finally {
      for (const route of routes) {
        await t.db.providerRoute.update({ where: { id: route.id }, data: { totalTimeoutMs: route.totalTimeoutMs } });
      }
    }
  });

  it('edits an uploaded picture and keeps the result labelled as demo', async () => {
    const owner = await member();
    expect((await owner.data<MediaModelDto[]>('GET', '/media/models')).find((x) => x.id === image.model)!.imageEdit).toBe(true);
    const boundary = 'studio-test-boundary';
    const field = (name: string, value: string) => `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const upload = (name: string, body: Buffer) =>
      t.app.inject({
        method: 'POST',
        url: '/api/studio/media/image-edits',
        cookies: owner.cookies,
        headers: { ...owner.headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(
            field('model', image.model) +
              field('prompt', 'make it blue') +
              field('count', '1') +
              `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: image/png\r\n\r\n`,
          ),
          body,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    expect((await upload('a.png', Buffer.from('not a picture'))).statusCode).toBeGreaterThanOrEqual(400);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
    const res = await upload('a.png', png);
    expect(res.statusCode, res.body).toBeLessThan(300);
    const { id } = res.json<{ data: MediaJobDto }>().data;
    const stored = await t.db.studioMediaJob.findFirstOrThrow({ where: { id } });
    expect(stored.input).toMatchObject({ mediaType: 'image/png', size: png.length });
    await owner.run(id);
    const done = await owner.job(id);
    expect(done).toMatchObject({ status: 'COMPLETE', demo: true });
    expect(done.files).toHaveLength(1);
    expect((await owner.call('DELETE', `/media/jobs/${id}`)).statusCode).toBe(200);
  });
});

describe('wav length', () => {
  it('is measured from the samples that are really there', () => {
    expect(wavSeconds(wav(3))).toBe(3);
    expect(wavSeconds(wav(3).subarray(0, 44 + 16_000))).toBe(1);
    expect(wavSeconds(Buffer.from('RIFFxxxxWAVE'))).toBeNull();
  });
});
