import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  AppError,
  CLOCK,
  DIRECTORY_PORT,
  EVENT_BUS,
  GatewayError,
  JOB_REGISTRY,
} from '@muxai/contracts';
import type {
  ApiKeyPrincipal,
  Clock,
  DirectoryPort,
  EventBus,
  JobRegistry,
} from '@muxai/contracts';
import type { GatewayBatch, Prisma } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { CredentialVault } from '../credential-vault.ts';
import { renderDialectError } from '../dialect-errors.ts';
import { OrchestratorService } from '../orchestrator.service.ts';
import { CREDENTIAL_VAULT } from '../tokens.ts';
import { BATCH_ENDPOINTS, prepareBatchItem, type BatchEndpoint } from './batch-endpoints.ts';

export const BATCH_JOB = 'gateway.batches';
const MAX_ITEMS = 1_000;
const MAX_WAITING_PER_WORKSPACE = 10_000;
const HOUR_MS = 3_600_000;
const EXPIRES_AFTER_MS = 24 * HOUR_MS;
const RESULTS_KEPT_MS = 72 * HOUR_MS;
const PARALLEL = 4;
/** One job run stays below the queue's limit of 15 minutes: start for 5, then let items finish. */
const START_FOR_MS = 5 * 60_000;
const ITEM_TIMEOUT_MS = 8 * 60_000;
/** Longer than an item can take, settlement retries included: its worker must have died. */
const INTERRUPTED_AFTER_MS = 15 * 60_000;

const createSchema = z.strictObject({
  endpoint: z.enum(BATCH_ENDPOINTS),
  requests: z
    .array(
      z.strictObject({
        custom_id: z.string().min(1).max(64),
        body: z.record(z.string(), z.unknown()),
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().max(64).optional(),
});

interface ClaimedItem {
  id: string;
  batch_id: string;
  endpoint: string;
  workspace_id: string;
  api_key_id: string;
  owner_user_id: string | null;
  request: Uint8Array | null;
}

/**
 * Asynchronous requests of one API key. Every item is an ordinary request: own hold, own settlement,
 * same prices and limits. An item is started at most once, so an interrupted one is reported as
 * failed and never repeated: the supplier may already have been paid for it.
 */
@Injectable()
export class BatchService implements OnModuleInit {
  private readonly logger = new Logger('GatewayBatches');

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: OrchestratorService,
    @Inject(CREDENTIAL_VAULT) private readonly vault: CredentialVault,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    this.events.subscribe('apikey.revoked', ({ apiKeyId }) => this.cancelWhere({ apiKeyId }));
    for (const type of ['workspace.suspended', 'workspace.deleted'] as const)
      this.events.subscribe(type, ({ workspaceId }) => this.cancelWhere({ workspaceId }));
    for (const type of ['member.suspended', 'member.removed'] as const) {
      this.events.subscribe(type, ({ workspaceId, userId }) =>
        this.cancelWhere({ workspaceId, ownerUserId: userId }),
      );
    }
  }

  // ---------- Customer operations ----------

  /**
   * With an idempotency key the batch ID follows from it, so a repeated request finds the first batch
   * and two at the same time meet at the primary key. The key stays taken for good.
   */
  async create(
    principal: ApiKeyPrincipal,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)) {
      throw invalid('Use 1 to 255 visible ASCII characters.', 'Idempotency-Key');
    }
    const { endpoint, requests } = parse(createSchema, body);
    const seen = new Set<string>();
    requests.forEach((entry, i) => {
      if (seen.has(entry.custom_id))
        throw invalid('Every custom_id must be unique.', `requests[${i}].custom_id`);
      seen.add(entry.custom_id);
      if (entry.body.stream === true)
        throw invalid('Batch requests cannot stream.', `requests[${i}].body.stream`);
      try {
        prepareBatchItem(endpoint, entry.body);
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        const param = typeof error.details.param === 'string' ? `.${error.details.param}` : '';
        throw new GatewayError(error.code, error.message, {
          ...error.details,
          param: `requests[${i}].body${param}`,
        });
      }
    });

    const { workspaceId, apiKeyId, ownerUserId } = principal;
    const id = `batch_${idempotencyKey === undefined ? nanoid(24) : hash(`${apiKeyId}\0${idempotencyKey}`)}`;
    const earlier = async (): Promise<Record<string, unknown> | null> => {
      const batch =
        idempotencyKey === undefined
          ? null
          : await this.prisma.client.gatewayBatch.findFirst({
              where: { id, ...owned(principal) },
              include: { items: { select: { customId: true }, orderBy: { position: 'asc' } } },
            });
      if (!batch) return null;
      const same =
        batch.endpoint === endpoint &&
        batch.items.length === requests.length &&
        batch.items.every((item, i) => item.customId === requests[i]?.custom_id);
      if (!same)
        throw invalid('This key was already used for a different batch.', 'Idempotency-Key');
      return this.render(batch);
    };
    const first = await earlier();
    if (first) return first;
    const waiting = await this.prisma.client.gatewayBatchItem.count({
      where: { status: 'PENDING', batch: { workspaceId } },
    });
    if (waiting + requests.length > MAX_WAITING_PER_WORKSPACE) {
      throw new GatewayError(
        'limit_exceeded',
        `At most ${MAX_WAITING_PER_WORKSPACE} batch requests can wait at the same time.`,
      );
    }
    const now = this.clock.now();
    const items = requests.map((entry, position) => {
      const itemId = nanoid(24);
      return {
        id: itemId,
        batchId: id,
        position,
        customId: entry.custom_id,
        request: this.seal(itemId, 'request', entry.body),
      };
    });
    const insert = this.prisma.client.$transaction(
      async (tx) => {
        const created = await tx.gatewayBatch.create({
          data: {
            id,
            workspaceId,
            apiKeyId,
            ownerUserId,
            endpoint,
            total: requests.length,
            createdAt: now,
            expiresAt: new Date(now.getTime() + EXPIRES_AFTER_MS),
          },
        });
        for (let i = 0; i < items.length; i += 100)
          await tx.gatewayBatchItem.createMany({ data: items.slice(i, i + 100) });
        return created;
      },
      { timeout: 30_000 },
    );
    let batch: GatewayBatch;
    try {
      batch = await insert;
    } catch (error) {
      const winner = (error as { code?: unknown }).code === 'P2002' ? await earlier() : null;
      if (winner) return winner;
      throw error;
    }
    // Without the message the scheduled run finds the batch within a minute.
    await this.wakeWorker();
    return this.render(batch);
  }

  async list(principal: ApiKeyPrincipal, query: unknown): Promise<Record<string, unknown>> {
    const { limit, after } = parse(listSchema, query);
    if (after !== undefined) await this.find(principal, after);
    const rows = await this.prisma.client.gatewayBatch.findMany({
      where: owned(principal),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(after === undefined ? {} : { cursor: { id: after }, skip: 1 }),
    });
    const data = await Promise.all(rows.slice(0, limit).map((batch) => this.render(batch)));
    return { object: 'list', data, has_more: rows.length > limit };
  }

  async get(principal: ApiKeyPrincipal, id: string): Promise<Record<string, unknown>> {
    return this.render(await this.find(principal, id));
  }

  /** Items that have not started are dropped; running ones finish and are charged. */
  async cancel(principal: ApiKeyPrincipal, id: string): Promise<Record<string, unknown>> {
    await this.find(principal, id);
    await this.cancelWhere({ id });
    return this.get(principal, id);
  }

  /** One JSON line per finished item, in the order they were sent. */
  async results(principal: ApiKeyPrincipal, id: string): Promise<AsyncGenerator<string>> {
    const batch = await this.find(principal, id);
    if (batch.purgedAt !== null)
      throw AppError.notFound('The results of this batch have been deleted.');
    return this.resultLines(batch);
  }

  private async *resultLines(batch: GatewayBatch): AsyncGenerator<string> {
    for (let from = 0; from < batch.total; from += 100) {
      const items = await this.prisma.client.gatewayBatchItem.findMany({
        where: {
          batchId: batch.id,
          position: { gte: from, lt: from + 100 },
          status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] },
        },
        orderBy: { position: 'asc' },
      });
      for (const item of items) {
        const body = item.response && this.open(item.id, 'response', item.response);
        yield `${JSON.stringify({
          id: item.id,
          custom_id: item.customId,
          response: item.response
            ? { status_code: item.httpStatus, request_id: item.requestId, body }
            : null,
          error: item.response
            ? null
            : item.status === 'CANCELLED'
              ? {
                  code: 'cancelled',
                  message:
                    'Not started: the batch was cancelled or expired, or its API key is no longer active.',
                }
              : {
                  code: 'interrupted',
                  message:
                    'The request was interrupted. It was not repeated because it may already have been charged; look it up by its request ID.',
                  request_id: item.requestId,
                },
        })}\n`;
      }
    }
  }

  private async find(principal: ApiKeyPrincipal, id: string): Promise<GatewayBatch> {
    const batch = await this.prisma.client.gatewayBatch.findFirst({
      where: { id, ...owned(principal) },
    });
    if (!batch) throw AppError.notFound('Batch not found.');
    return batch;
  }

  private async render(batch: GatewayBatch): Promise<Record<string, unknown>> {
    const groups = await this.prisma.client.gatewayBatchItem.groupBy({
      by: ['status'],
      where: { batchId: batch.id },
      _count: true,
    });
    const of = (status: string): number =>
      groups.find((group) => group.status === status)?._count ?? 0;
    const seconds = (date: Date | null, plus = 0): number | null =>
      date && Math.floor((date.getTime() + plus) / 1_000);
    return {
      id: batch.id,
      object: 'batch',
      endpoint: batch.endpoint,
      status: batch.status.toLowerCase(),
      created_at: seconds(batch.createdAt),
      expires_at: seconds(batch.expiresAt),
      completed_at: seconds(batch.completedAt),
      results_deleted_at: seconds(
        batch.purgedAt ?? batch.completedAt,
        batch.purgedAt ? 0 : RESULTS_KEPT_MS,
      ),
      request_counts: {
        total: batch.total,
        completed: of('SUCCEEDED'),
        failed: of('FAILED'),
        cancelled: of('CANCELLED'),
      },
    };
  }

  private async cancelWhere(where: Prisma.GatewayBatchWhereInput): Promise<void> {
    const batches = await this.prisma.client.gatewayBatch.updateManyAndReturn({
      where: { ...where, status: 'IN_PROGRESS' },
      data: { status: 'CANCELLING' },
      select: { id: true },
    });
    for (const { id } of batches) await this.closeFinished(id);
  }

  // ---------- Worker ----------

  private wakeWorker(): Promise<void> {
    return this.jobs
      .enqueue(BATCH_JOB, { workspaceId: null, payload: {} }, { dedupeKey: 'run' })
      .catch((error: unknown) => this.logger.warn(`could not enqueue: ${describeError(error)}`));
  }

  /** Runs waiting items of all batches, taking turns between batches. */
  async runWaiting(): Promise<void> {
    await this.sweep();
    const until = performance.now() + START_FOR_MS;
    // Batches that hit a rate limit wait for the next run.
    const paused = new Set<string>();
    const lane = async (): Promise<boolean> => {
      while (performance.now() < until) {
        const item = await this.claim([...paused]);
        if (!item) return false;
        if (!(await this.runItem(item))) paused.add(item.batch_id);
      }
      return true;
    };
    const timeLeftOver = await Promise.all(Array.from({ length: PARALLEL }, lane));
    if (timeLeftOver.includes(true)) await this.wakeWorker();
  }

  private async claim(paused: string[]): Promise<ClaimedItem | null> {
    const now = this.clock.now();
    const [item] = await this.prisma.client.$queryRaw<ClaimedItem[]>`
      UPDATE gateway_batch_items item
         SET status = 'RUNNING', started_at = ${now}
        FROM gateway_batches batch
       WHERE batch.id = item.batch_id AND item.id = (
         SELECT i.id FROM gateway_batch_items i JOIN gateway_batches b ON b.id = i.batch_id
          WHERE i.status = 'PENDING' AND b.status = 'IN_PROGRESS' AND b.expires_at > ${now}
            AND b.id <> ALL(${paused})
          ORDER BY i.position, b.created_at
          LIMIT 1 FOR UPDATE OF i SKIP LOCKED)
      RETURNING item.id, item.batch_id, batch.endpoint, batch.workspace_id, batch.api_key_id,
                batch.owner_user_id, item.request`;
    return item ?? null;
  }

  /** False when the item has to wait. */
  private async runItem(item: ClaimedItem): Promise<boolean> {
    const endpoint = item.endpoint as BatchEndpoint;
    const requestId = `req_${nanoid(24)}`;
    // Recorded first, so that an interrupted item can be traced.
    await this.prisma.client.gatewayBatchItem.update({
      where: { id: item.id },
      data: { requestId },
    });
    let status = 200;
    let body: unknown;
    try {
      if (!item.request) throw new Error('the request of a waiting item is missing');
      if (!(await this.directory.isApiKeyActive(item.workspace_id, item.api_key_id))) {
        await this.stopForInactiveKey(item);
        return true;
      }
      await this.assertStillAllowed(item);
      const run = prepareBatchItem(endpoint, this.open(item.id, 'request', item.request));
      body = await run(this.orchestrator, {
        principal: {
          kind: 'api_key',
          apiKeyId: item.api_key_id,
          workspaceId: item.workspace_id,
          ownerUserId: item.owner_user_id,
        },
        requestId,
        signal: AbortSignal.timeout(ITEM_TIMEOUT_MS),
      });
    } catch (error) {
      if (isTemporary(error)) {
        await this.prisma.client.gatewayBatchItem.updateMany({
          where: { id: item.id, status: 'RUNNING' },
          data: { status: 'PENDING', startedAt: null, requestId: null },
        });
        return false;
      }
      ({ status, body } = renderDialectError(error, endpoint === '/v1/messages'));
    }
    await this.prisma.client.gatewayBatchItem.updateMany({
      where: { id: item.id, status: 'RUNNING' },
      data: {
        status: status === 200 ? 'SUCCEEDED' : 'FAILED',
        httpStatus: status,
        response: this.seal(item.id, 'response', body),
        request: null,
        completedAt: this.clock.now(),
      },
    });
    await this.closeFinished(item.batch_id);
    return true;
  }

  /** Expired, or revoked while the event got lost. This item has not started either. */
  private async stopForInactiveKey(item: ClaimedItem): Promise<void> {
    await this.prisma.client.gatewayBatchItem.updateMany({
      where: { id: item.id, status: 'RUNNING' },
      data: { status: 'CANCELLED', request: null, requestId: null, completedAt: this.clock.now() },
    });
    await this.cancelWhere({ apiKeyId: item.api_key_id });
    await this.closeFinished(item.batch_id);
  }

  /** The owner was checked when the batch was sent, possibly hours ago. */
  private async assertStillAllowed(item: ClaimedItem): Promise<void> {
    const workspace = await this.directory.getWorkspace(item.workspace_id);
    const allowed =
      workspace?.status === 'ACTIVE' &&
      (item.owner_user_id === null ||
        (await this.directory.isActiveMember(item.workspace_id, item.owner_user_id)));
    if (!allowed)
      throw new GatewayError(
        'permission_denied',
        'The owner of this batch has no access any more.',
      );
  }

  /** Expired, interrupted and old batches. */
  private async sweep(): Promise<void> {
    const { client } = this.prisma;
    const now = this.clock.now();
    await client.gatewayBatchItem.updateMany({
      where: {
        status: 'RUNNING',
        startedAt: { lt: new Date(now.getTime() - INTERRUPTED_AFTER_MS) },
      },
      data: { status: 'FAILED', request: null, completedAt: now },
    });
    await client.gatewayBatchItem.updateMany({
      where: { status: 'PENDING', batch: { expiresAt: { lte: now } } },
      data: { status: 'CANCELLED', request: null, completedAt: now },
    });
    await this.closeFinished(null);
    const purge = await client.gatewayBatch.findMany({
      where: {
        purgedAt: null,
        completedAt: { lt: new Date(now.getTime() - RESULTS_KEPT_MS) },
      },
      select: { id: true },
      take: 100,
    });
    for (const { id } of purge) {
      await client.$transaction([
        client.gatewayBatchItem.updateMany({ where: { batchId: id }, data: { response: null } }),
        client.gatewayBatch.update({ where: { id }, data: { purgedAt: now } }),
      ]);
    }
  }

  /** Drops what waits in cancelled batches and closes batches with nothing left to do. */
  private async closeFinished(batchId: string | null): Promise<void> {
    const { client } = this.prisma;
    const now = this.clock.now();
    const only = batchId === null ? {} : { id: batchId };
    await client.gatewayBatchItem.updateMany({
      where: { status: 'PENDING', batch: { ...only, status: 'CANCELLING' } },
      data: { status: 'CANCELLED', request: null, completedAt: now },
    });
    for (const [from, to] of [
      ['IN_PROGRESS', 'COMPLETED'],
      ['CANCELLING', 'CANCELLED'],
    ] as const) {
      await client.gatewayBatch.updateMany({
        where: {
          ...only,
          status: from,
          items: { none: { status: { in: ['PENDING', 'RUNNING'] } } },
        },
        data: { status: to, completedAt: now },
      });
    }
  }

  private seal(itemId: string, part: string, value: unknown): Uint8Array<ArrayBuffer> {
    return this.vault.seal(`batch:${itemId}:${part}`, { json: JSON.stringify(value) });
  }
  private open(itemId: string, part: string, blob: Uint8Array): unknown {
    return JSON.parse(this.vault.open(`batch:${itemId}:${part}`, blob).json ?? 'null');
  }
}

const hash = (text: string): string =>
  createHash('sha256').update(text).digest('base64url').slice(0, 32);

const owned = ({ workspaceId, apiKeyId }: ApiKeyPrincipal): Prisma.GatewayBatchWhereInput => ({
  workspaceId,
  apiKeyId,
});

const invalid = (message: string, param: string): GatewayError =>
  new GatewayError('invalid_request', message, { param });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw invalid(issue?.message ?? 'Invalid request.', issue?.path.join('.') || 'body');
}

/** Refused before anything ran, and expected to pass later. */
function isTemporary(error: unknown): boolean {
  if (!(error instanceof GatewayError)) return false;
  if (error.code === 'service_unavailable') return true;
  // Only request and token limits have a window; a request above the whole limit never fits.
  const { window, metric, limit, current } = error.details as Record<string, unknown>;
  return (
    error.code === 'limit_exceeded' &&
    window !== undefined &&
    !(metric === 'tokens' && Number(current) === 0 && Number(limit) > 0)
  );
}
