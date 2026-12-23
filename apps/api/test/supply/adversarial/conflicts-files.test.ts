// The routes that do something besides their transaction: store a file, ask the supplier, queue a
// job. After a conflict at any write: what is left, what is the caller told, is the repeat safe?
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_PORT,
  GATEWAY_CLIENT,
  STORAGE_PORT,
  type BillingPort,
  type GatewayClient,
  type MediaJobDto,
  type StoragePort,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { StudioMediaJobRunner } from '../../../src/domains/studio/jobs/media.job.ts';
import {
  attempt,
  authorizeInput,
  cents,
  DOLLAR_PRICES,
  providerUsage,
} from '../../billing/harness.ts';
import type { SessionClient } from '../../identity/helpers.ts';
import { WriteFaults } from './faults.ts';
import { sweepOne } from './sweep.ts';
import { at, World, type Customer } from './world.ts';

let w: World;
let faults: WriteFaults;
let customer: Customer;
let modelId: string;
/** Private files that exist, by what was stored and what was deleted since the test began. */
const files = new Set<string>();
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer({ seats: true });
  modelId = `model_${randomUUID()}`;
  await w.t.app.get(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  const storage = w.t.app.get<StoragePort>(STORAGE_PORT);
  const [put, remove] = [storage.put.bind(storage), storage.delete.bind(storage)];
  vi.spyOn(storage, 'put').mockImplementation(async (...args) => {
    const stored = await put(...args);
    files.add(stored.objectId);
    return stored;
  });
  vi.spyOn(storage, 'delete').mockImplementation(async (...args) => {
    await remove(...args);
    files.delete(args[0].objectId);
  });
  faults = await WriteFaults.open(w.t.env.DATABASE_URL);
}, 60_000);
beforeEach(() => files.clear());
afterEach(() => w.retireAll());
afterAll(async () => {
  await faults.close();
  await w.stop();
});

const upload = (
  session: SessionClient,
  url: string,
  file: { name: string; type: string; body: Buffer },
  fields: Record<string, string> = {},
) => {
  const mark = 'vega-boundary';
  const part = (headers: string, body: Buffer | string) =>
    Buffer.concat([
      Buffer.from(`--${mark}\r\ncontent-disposition: form-data; ${headers}\r\n\r\n`),
      Buffer.from(body),
      Buffer.from('\r\n'),
    ]);
  const payload = Buffer.concat([
    ...Object.entries(fields).map(([name, value]) => part(`name="${name}"`, value)),
    part(`name="file"; filename="${file.name}"\r\ncontent-type: ${file.type}`, file.body),
    Buffer.from(`--${mark}--\r\n`),
  ]);
  return session.request('POST', url, payload, {
    'content-type': `multipart/form-data; boundary=${mark}`,
  });
};
const PNG = {
  name: 'a.png',
  type: 'image/png',
  body: Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  ),
};
/** One second of silence. */
function wav() {
  const body = Buffer.alloc(44 + 16_000);
  body.write('RIFF', 0);
  body.writeUInt32LE(body.length - 8, 4);
  body.write('WAVEfmt ', 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(8_000, 24);
  body.writeUInt32LE(16_000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write('data', 36);
  body.writeUInt32LE(16_000, 40);
  return { name: 'a.wav', type: 'audio/wav', body };
}
const clean = async (name: string, call: Parameters<typeof sweepOne>[2]) => {
  const swept = await sweepOne(faults, name, call);
  expect(swept.wrong).toEqual([]);
  expect(swept.writes, name).toBeGreaterThan(0);
  expect(swept.after, name).toEqual([]);
};

describe('money', () => {
  it('a proof of payment: one file is kept, that of the upload that worked', async () => {
    const { admin } = customer;
    const created = await admin.request('POST', '/api/billing/payments', {
      purpose: 'TOPUP',
      amountToman: '3000000',
    });
    const { id } = created.json<{ data: { id: string } }>().data;
    const send = () => upload(admin, `/api/billing/payments/${id}/proof`, PNG);
    // The first one, and one that replaces it.
    for (let i = 0; i < 2; i += 1) {
      await clean('proof', send);
      const { proofObjectId } = await w.t.db.payment.findUniqueOrThrow({ where: { id } });
      expect([...files]).toEqual([proofObjectId]);
    }
  });

  it('a refund of usage: the repeat gives the money back once', async () => {
    const { principal, workspaceId } = customer;
    const billing = w.t.app.get<BillingPort>(BILLING_PORT);
    const input = authorizeInput(workspaceId, modelId, cents(100), { principal });
    const { reservationId } = await billing.authorize(input);
    const usage = providerUsage({ outputTokens: cents(100) });
    await billing.settle({
      reservationId,
      usage,
      outcome: 'completed',
      attempts: [attempt({ usage, landedUnitCosts: null })],
    });
    const { requestId } = input;
    const { id } = await w.t.db.usageRecord.findFirstOrThrow({ where: { requestId } });
    const available = async () =>
      (await w.t.db.walletBalance.findUniqueOrThrow({ where: { workspaceId } })).available;
    const before = await available();
    const refund = () =>
      w.operator.request('POST', `/api/admin/billing/usage/${id}/refund`, {
        amount: '0.25',
        reason: 'the answer was empty',
        idempotencyKey: `refund-${requestId}`,
      });
    await clean('refund', refund);
    expect((await refund()).statusCode).toBeLessThan(300);
    expect((await available()) - before).toBe(250_000_000n);
  });

  it('an expense and its reversal: each is booked once', async () => {
    const { accounts } = await w.supply(customer, 1);
    const accountId = accounts[0]!;
    const booked = () => w.t.db.supplyExpense.count({ where: { accountId } });
    const before = await booked();
    const body = {
      kind: 'OTHER_FEE',
      amount: '3',
      currency: 'USD',
      paidAt: at(-1),
      accountId,
      recognition: 'IMMEDIATE',
      idempotencyKey: randomUUID(),
    };
    const record = () => w.raw('POST', '/expenses', body);
    await clean('expense', record);
    const again = (await record()).json<{ data: SupplyExpenseDto }>().data;
    expect(await booked()).toBe(before + 1);
    const reverse = () => w.raw('POST', `/expenses/${again.id}/reverse`, { reason: 'twice' });
    await clean('reversal', reverse);
    expect((await reverse()).statusCode).toBe(409);
    expect(await booked()).toBe(before + 2);
  });
});

describe('what the supplier was asked', () => {
  const account = async () => {
    const quota = [{ allowance: '100', supplierKey: 'requests' }];
    const { accounts } = await w.supply(customer, 1, {
      quota,
      supplier: {
        windows: [
          { key: 'requests', unit: 'REQUESTS', allowance: 100, kind: 'FIXED', sizeSeconds: 86_400 },
        ],
      },
    });
    return accounts[0]!;
  };

  it('a verification changes nothing before it is recorded', async () => {
    const id = await account();
    await clean('verify', () => w.raw('POST', `/accounts/${id}/verify`));
  });

  it('a quota refresh: a stored report is never answered with a conflict', async () => {
    const id = await account();
    const refresh = () => w.raw('POST', `/accounts/${id}/refresh-quota`);
    const reports = () => w.t.db.supplyQuotaSnapshot.count({ where: { accountId: id } });
    const { wrong, writes } = await sweepOne(faults, 'refresh', refresh);
    expect(wrong).toEqual([]);
    expect(writes).toBeGreaterThan(0);
    // The follow-up fails for good: the report counts, the answer says so.
    for (const nth of [1, 2, -1]) {
      const before = await reports();
      const { result } = await faults.during(nth, refresh, 'audit_log');
      expect(result.statusCode, result.body).toBeLessThan(300);
      expect(result.json()).toMatchObject({ data: { supported: true, windows: 1 } });
      expect(await reports()).toBe(before + 1);
    }
    expect(await w.differences()).toEqual([]);
  });

  it('an import whose summary cannot be written still says what it stored', async () => {
    const agreementId = await w.agreement(await w.supplierId());
    const row = { supplierAccountReference: `row-${randomUUID().slice(0, 8)}`, displayName: 'Row' };
    const columns = {
      ...row,
      agreementId,
      providerId: w.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    };
    const csv = `${Object.keys(columns).join()}\n${Object.values(columns).join()}\n`;
    const run = () => w.raw('POST', '/accounts/import', { csv, dryRun: false });
    const summaries = () =>
      w.t.db.auditLogEntry.count({ where: { action: 'supply.accounts.imported' } });
    const before = await summaries();
    expect((await run()).json()).toMatchObject({ data: { created: 1, failed: 0 } });
    // The row is there already, so the summary is the only write.
    const once = await faults.during(1, run, 'audit_log');
    expect(once.failedAt).toBe('audit_log');
    expect(once.result.json()).toMatchObject({ data: { created: 0, unchanged: 1, failed: 0 } });
    expect(await summaries()).toBe(before + 2);
    const never = await faults.during(-1, run, 'audit_log');
    expect(never.result.json()).toMatchObject({ data: { created: 0, unchanged: 1, failed: 0 } });
    expect(await summaries()).toBe(before + 2);
  });
});

describe('media', () => {
  const media = '/api/studio/media';
  const image = { type: 'image', model: 'muxai-demo-image', prompt: 'a cat', count: 1 };
  const jobs = () => w.t.db.studioMediaJob.count({ where: { workspaceId: customer.workspaceId } });
  const jobOf = (res: { json: () => unknown }) => (res.json() as { data: MediaJobDto }).data;
  const run = (jobId: string) =>
    w.t.app
      .get(StudioMediaJobRunner, { strict: false })
      .run({ workspaceId: customer.workspaceId, payload: { jobId } });

  it('a job is queued, cancelled and removed once', async () => {
    const { admin } = customer;
    const before = await jobs();
    await clean('queue', () => admin.request('POST', `${media}/jobs`, image));
    expect(await jobs()).toBe(before + 1);
    const { id } = await w.t.db.studioMediaJob.findFirstOrThrow({
      where: { workspaceId: customer.workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    await clean('cancel', () => admin.request('POST', `${media}/jobs/${id}/cancel`));
    await clean('remove', () => admin.request('DELETE', `${media}/jobs/${id}`));
    expect(await jobs()).toBe(before);
  });

  it.each([
    [
      'a recording',
      () => upload(customer.admin, `${media}/transcriptions?model=muxai-demo-transcribe`, wav()),
    ],
    [
      'a picture',
      () =>
        upload(customer.admin, `${media}/image-edits`, PNG, {
          model: 'muxai-demo-image',
          prompt: 'brighter',
        }),
    ],
  ])('%s that no job knows is not kept', async (name, send) => {
    const before = await jobs();
    await clean(name, send);
    expect(await jobs()).toBe(before + 1);
    // Nobody can see or delete a file without a job.
    expect(files.size).toBe(1);
  });

  it('what a member has paid for is delivered, whichever write of the job fails', async () => {
    const wrong: string[] = [];
    let through = false;
    for (let nth = 1; nth < 60 && !through; nth += 1) {
      const { id } = jobOf(await customer.admin.request('POST', `${media}/jobs`, image));
      files.clear();
      const { result, failedAt } = await faults.during(nth, () =>
        run(id).then(
          () => 'ended',
          () => 'threw',
        ),
      );
      const job = await w.t.db.studioMediaJob.findUniqueOrThrow({ where: { id } });
      const usage = job.requestId
        ? await w.t.db.usageRecord.findFirst({ where: { requestId: job.requestId } })
        : null;
      const kept = Array.isArray(job.files) ? job.files.length : 0;
      const what = `write ${nth} (${failedAt}): ${result}, ${job.status}, charged ${usage?.charged ?? 0n}, files ${files.size}, shown ${kept}`;
      if ((usage?.charged ?? 0n) > 0n && job.status !== 'COMPLETE') wrong.push(what);
      if (files.size !== kept) wrong.push(`${what} (orphan)`);
      through = failedAt === null;
    }
    expect(through).toBe(true);
    expect(wrong).toEqual([]);
  }, 60_000);

  it('the result of a paid job is stored although the first try meets a conflict', async () => {
    const { id } = jobOf(await customer.admin.request('POST', `${media}/jobs`, image));
    const { db } = w.t;
    // Progress is written beside the job, so the number of its writes before this one varies.
    await db.$executeRaw`CREATE SEQUENCE vega_result`;
    await db.$executeRaw`CREATE FUNCTION vega_result() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('vega_result') = 1 THEN
        RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
      END IF;
      RETURN NEW; END $$`;
    try {
      await db.$executeRaw`CREATE TRIGGER vega_result BEFORE UPDATE ON studio_media_jobs
        FOR EACH ROW WHEN (NEW.status = 'COMPLETE') EXECUTE FUNCTION vega_result()`;
      await run(id);
    } finally {
      await db.$executeRaw`DROP FUNCTION vega_result() CASCADE`;
      await db.$executeRaw`DROP SEQUENCE vega_result`;
    }
    const job = await db.studioMediaJob.findUniqueOrThrow({ where: { id } });
    const { charged } = await db.usageRecord.findFirstOrThrow({
      where: { requestId: job.requestId! },
    });
    const shown = Array.isArray(job.files) ? job.files.length : 0;
    expect({ charged: charged > 0n, status: job.status, shown, stored: files.size }).toEqual({
      charged: true,
      status: 'COMPLETE',
      shown: 1,
      stored: 1,
    });
  });

  it('a job that keeps its result late, or comes twice, is generated and charged once', async () => {
    const { db, app } = w.t;
    const { id } = jobOf(await customer.admin.request('POST', `${media}/jobs`, image));
    const generate = vi.spyOn(app.get<GatewayClient>(GATEWAY_CLIENT), 'media');
    const put = vi.spyOn(app.get<StoragePort>(STORAGE_PORT), 'put');
    const kept = put.getMockImplementation()!;
    put.mockRejectedValueOnce(new Error('disk busy')).mockRejectedValueOnce(new Error('disk busy'));
    try {
      await Promise.all([run(id), run(id)]);
      await run(id);
      const job = await db.studioMediaJob.findUniqueOrThrow({ where: { id } });
      expect(job.status).toBe('COMPLETE');
      expect(generate).toHaveBeenCalledTimes(1);
      expect(await db.usageRecord.count({ where: { requestId: job.requestId! } })).toBe(1);
      expect(files.size).toBe(1);
    } finally {
      put.mockImplementation(kept);
      generate.mockRestore();
    }
  });

  it('a discarded upload is gone from the storage', async () => {
    const storage = w.t.app.get<StoragePort>(STORAGE_PORT);
    const seen: string[] = [];
    const add = vi.spyOn(files, 'add').mockImplementation((objectId) => {
      seen.push(objectId);
      return files;
    });
    const send = () =>
      upload(customer.admin, `${media}/transcriptions?model=muxai-demo-transcribe`, wav());
    const { result } = await faults.during(1, send, 'studio_media_jobs');
    add.mockRestore();
    expect(result.statusCode).toBe(409);
    expect(seen).toHaveLength(1);
    const ref = { workspaceId: customer.workspaceId, area: 'media' as const, objectId: seen[0]! };
    await expect(storage.getForWorkspace(ref, customer.workspaceId)).rejects.toThrow();
  });
});
