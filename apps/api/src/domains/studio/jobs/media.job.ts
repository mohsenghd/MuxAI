// Runs one media generation: progress, cancellation, one billed gateway call, private storage.
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { CLOCK, DIRECTORY_PORT, GATEWAY_CLIENT, JOB_REGISTRY, STORAGE_PORT } from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  Clock,
  DirectoryPort,
  GatewayClient,
  JobEnvelope,
  JobRegistry,
  MediaFile,
  MediaOperationName,
  StoragePort,
} from '@muxai/contracts';
import type { Prisma, StudioMediaJob } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { failureCode, jobPrincipal } from '../job-principal.ts';
import { StudioModelsService } from '../models.service.ts';
import { MEDIA_JOB, MEDIA_TOOL, type MediaParams, type StoredMedia } from '../media.service.ts';
import { newRequestId } from '../stream-run.ts';

const CANCEL_POLL_MS = 300;
const HEARTBEAT_MS = 30_000;
/** Waits between the tries to keep a result that has been paid for. */
const KEEP_RETRY_MS = [100, 500, 2_000, 10_000, 30_000];
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'video/mp4': 'mp4' };

/** Only for work that may be repeated: nothing that calls the provider or bills. */
async function retried<T>(work: () => Promise<T>): Promise<T> {
  for (const delay of KEEP_RETRY_MS) {
    try {
      return await work();
    } catch {
      await sleep(delay);
    }
  }
  return work();
}

@Injectable()
export class StudioMediaJobRunner implements OnModuleInit {
  private readonly logger = new Logger('StudioMedia');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(GATEWAY_CLIENT) private readonly gateway: GatewayClient,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly models: StudioModelsService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register<{ jobId: string }>(MEDIA_JOB, (job) => this.run(job), { concurrency: 2 });
  }

  async run({ workspaceId, payload }: JobEnvelope<{ jobId: string }>): Promise<void> {
    if (!workspaceId) return;
    const db = this.prisma.client;
    const where = { id: payload.jobId, workspaceId };
    const requestId = newRequestId();
    const claimed = await db.studioMediaJob.updateMany({
      where: { ...where, status: 'QUEUED' },
      data: { status: 'RUNNING', requestId, updatedAt: this.clock.now() },
    });
    if (claimed.count === 0) return;

    const stop = new AbortController();
    const poll = setInterval(() => {
      db.studioMediaJob
        .findFirst({ where, select: { status: true } })
        .then((row) => {
          if (!row || row.status === 'CANCELLED') stop.abort();
        })
        .catch(() => undefined);
    }, CANCEL_POLL_MS);
    // Tells readers this worker is alive, however long the provider takes.
    const heartbeat = setInterval(() => {
      db.studioMediaJob
        .updateMany({ where: { ...where, status: 'RUNNING' }, data: { updatedAt: this.clock.now() } })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    const fail = (errorCode: string) =>
      db.studioMediaJob.updateMany({ where: { ...where, status: 'RUNNING' }, data: { status: 'FAILED', errorCode } });

    const files: StoredMedia[] = [];
    /** Every file of the paid result is stored; only the job row may still be missing it. */
    let stored = false;
    let owner: Awaited<ReturnType<typeof jobPrincipal>> = null;
    try {
      const job = await db.studioMediaJob.findFirstOrThrow({ where });
      const principal = await jobPrincipal(this.directory, workspaceId, job.userId);
      if (!principal) return void (await fail('OWNER_NOT_ACTIVE'));
      owner = principal;
      // The plan may have changed since the job was queued.
      await this.models.requireTool(principal, MEDIA_TOOL[job.operation as MediaOperationName]);

      const result = await this.gateway.media(await this.request(job), principal, {
        funding: 'subscription',
        requestId,
        surface: 'studio_media',
        signal: stop.signal,
        onProgress: (percent) => {
          const progress = Math.min(99, Math.max(0, Math.round(percent)));
          // Updates can finish out of order; progress never goes backwards.
          void db.studioMediaJob
            .updateMany({ where: { ...where, status: 'RUNNING', progress: { lt: progress } }, data: { progress, updatedAt: this.clock.now() } })
            .catch(() => undefined);
        },
      });

      for (const [index, file] of result.files.entries()) {
        const name = `${result.demo ? 'demo-' : ''}${job.operation}-${job.id.slice(-6)}-${index + 1}.${EXTENSIONS[file.mediaType] ?? 'bin'}`;
        const { objectId } = await retried(() =>
          this.storage.put({ workspaceId, area: 'media', name }, file.data, { contentType: file.mediaType }),
        );
        files.push({ objectId, name, mediaType: file.mediaType, size: file.data.byteLength });
      }
      stored = true;
      // Paid for, so it is kept even if a cancel arrived while it was being delivered.
      // The charge is settled and cannot be released, so the result is kept: the write is tried again.
      const saved = await retried(() => db.studioMediaJob.updateMany({
        where,
        data: {
          status: 'COMPLETE',
          errorCode: null,
          progress: 100,
          demo: result.demo,
          files: files as unknown as Prisma.InputJsonValue,
          text: result.text ?? null,
          chargedNanoUsd: result.charged ?? null,
        },
      }));
      if (saved.count === 0) {
        for (const file of files) {
          await this.storage.delete({ workspaceId, area: 'media', objectId: file.objectId }, principal);
        }
      }
    } catch (error) {
      if (stored) {
        // Never reported as failed: the result exists. An operator can attach or refund it from this.
        this.logger.error(
          `media job ${payload.jobId}: paid result not recorded, request=${requestId} objects=${files.map((f) => f.objectId).join(',')}`,
        );
        return;
      }
      // Part of a result is no result, and nobody could reach these files.
      for (const file of owner ? files : []) {
        await this.storage.delete({ workspaceId, area: 'media', objectId: file.objectId }, owner!).catch(() => undefined);
      }
      if (!stop.signal.aborted) {
        await fail(failureCode(error));
        this.logger.warn(`media job ${payload.jobId} failed: ${failureCode(error)}`);
      }
    } finally {
      clearInterval(poll);
      clearInterval(heartbeat);
    }
  }

  private async request(job: StudioMediaJob): Promise<CanonicalMediaRequest> {
    const params = job.params as MediaParams;
    const { model, prompt, workspaceId } = job;
    switch (job.operation) {
      case 'image':
        return {
          type: 'image',
          model,
          prompt,
          count: params.count ?? 1,
          ...(params.size ? { size: params.size } : {}),
          ...(job.input ? { source: await this.inputFile(workspaceId, job) } : {}),
        };
      case 'speech':
        return { type: 'speech', model, text: prompt, ...(params.voice ? { voice: params.voice } : {}) };
      case 'video':
        return { type: 'video', model, prompt, durationSeconds: params.durationSeconds ?? 1, ...(params.size ? { size: params.size } : {}) };
      default:
        return {
          type: 'transcription',
          model,
          audio: await this.inputFile(workspaceId, job),
          durationSeconds: params.durationSeconds ?? 1,
          ...(params.language ? { language: params.language } : {}),
        };
    }
  }

  private async inputFile(workspaceId: string, job: StudioMediaJob): Promise<MediaFile> {
    const input = job.input as unknown as StoredMedia;
    const stream = await this.storage.getForWorkspace({ workspaceId, area: 'media', objectId: input.objectId }, workspaceId);
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(Buffer.from(part));
    return { data: Buffer.concat(parts), mediaType: input.mediaType };
  }
}
