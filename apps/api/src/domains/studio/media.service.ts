// Image, speech, transcription and video. Every generation is a job run by the worker; results are
// private files, and demo results are marked in the record, the file name and the response.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CLOCK,
  AppError,
  formatNanoUsd,
  GATEWAY_CLIENT,
  JOB_REGISTRY,
  MAX_AUDIO_BYTES,
  MAX_EDIT_IMAGE_BYTES,
  STORAGE_PORT,
} from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  DownloadLinkDto,
  GatewayClient,
  ImageEdit,
  Clock,
  JobRegistry,
  MediaJobDto,
  MediaModelDto,
  MediaOperationName,
  MediaRequestInput,
  NanoUsd,
  SessionPrincipal,
  StoragePort,
  TranscriptionQuery,
} from '@muxai/contracts';
import type { Prisma, StudioMediaJob } from '@muxai/database';
import { DownloadLinks } from '../../common/downloads/download-links.service.ts';
import { PrismaService } from '../../common/prisma.service.ts';
import { sanitizeFileName } from '../../common/storage/local-storage.ts';
import { detectFile } from './file-type.ts';
import { StudioModelsService } from './models.service.ts';
import { wavSeconds } from './wav.ts';

export const MEDIA_JOB = 'studio.media';
/** The plan feature each media operation belongs to. */
export const MEDIA_TOOL = { image: 'image', speech: 'audio', transcription: 'audio', video: 'video' } as const;
const MAX_LISTED = 30;
/** A queued job no worker has taken for this long will not be taken. */
export const STALE_QUEUED_MS = 15 * 60_000;
/** A running job reports a heartbeat; silence this long means its worker is gone. */
export const STALE_RUNNING_MS = 3 * 60_000;

export interface StoredMedia {
  objectId: string;
  name: string;
  mediaType: string;
  size: number;
}

export interface MediaParams {
  count?: number;
  size?: string;
  voice?: string;
  durationSeconds?: number;
  language?: string;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger('StudioMedia');

  constructor(
    private readonly prisma: PrismaService,
    private readonly models: StudioModelsService,
    private readonly links: DownloadLinks,
    @Inject(GATEWAY_CLIENT) private readonly gateway: GatewayClient,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Models with a media adapter that the member's plan allows. None means: not available. */
  async available(principal: SessionPrincipal): Promise<MediaModelDto[]> {
    const [all, allowed, tools] = await Promise.all([
      this.gateway.listModels(principal, { surface: 'studio' }),
      this.models.planModels(principal),
      this.models.tools(principal),
    ]);
    return all.flatMap((model) => {
      // Only the operations whose feature the plan includes.
      const operations = model.media?.operations.filter((op) => tools?.includes(MEDIA_TOOL[op])) ?? [];
      return model.media && operations.length && (!allowed || allowed.includes(model.id))
        ? [
            {
              id: model.id,
              displayName: model.displayName,
              operations,
              sizes: model.media.sizes ?? [],
              voices: model.media.voices ?? [],
              maxCount: model.media.maxCount ?? 1,
              maxDurationSeconds: model.media.maxDurationSeconds ?? null,
              imageEdit: model.media.imageEdit ?? false,
              demo: model.demo,
              ...(model.unavailable ? { unavailable: model.unavailable } : {}),
            },
          ]
        : [];
    });
  }

  async estimate(principal: SessionPrincipal, input: MediaRequestInput): Promise<NanoUsd> {
    await this.models.requireTool(principal, MEDIA_TOOL[input.type]);
    return this.gateway.estimateMedia(toRequest(input), principal, 'subscription');
  }

  async create(principal: SessionPrincipal, input: MediaRequestInput): Promise<MediaJobDto> {
    // Refuses a missing feature, or an unsupported size, voice or model now, not later in the job.
    await this.estimate(principal, input);
    const params: MediaParams =
      input.type === 'image'
        ? { count: input.count, ...(input.size ? { size: input.size } : {}) }
        : input.type === 'speech'
          ? input.voice
            ? { voice: input.voice }
            : {}
          : { durationSeconds: input.durationSeconds, ...(input.size ? { size: input.size } : {}) };
    return this.queue(principal, {
      operation: input.type,
      model: input.model,
      prompt: input.type === 'speech' ? input.text : input.prompt,
      params: params as Prisma.InputJsonValue,
    });
  }

  /** Changes an uploaded picture. The type is checked by content; the file is kept privately. */
  async editImage(
    principal: SessionPrincipal,
    edit: ImageEdit,
    fileName: string,
    body: Buffer,
  ): Promise<MediaJobDto> {
    await this.models.requireTool(principal, 'image');
    if (body.length > MAX_EDIT_IMAGE_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds the size limit', { limitBytes: MAX_EDIT_IMAGE_BYTES });
    }
    const name = sanitizeFileName(fileName);
    const file = detectFile(name, body);
    if (file.kind !== 'image') {
      throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'Upload a PNG, JPEG or WEBP picture');
    }
    // Refuses a model that cannot edit, or an unsupported size, before anything is stored.
    await this.gateway.estimateMedia(
      {
        type: 'image',
        model: edit.model,
        prompt: edit.prompt,
        count: edit.count,
        ...(edit.size ? { size: edit.size } : {}),
        source: { data: body, mediaType: file.mediaType },
      },
      principal,
      'subscription',
    );
    const stored = await this.storage.put({ workspaceId: principal.workspaceId, area: 'media', name }, body, {
      contentType: file.mediaType,
    });
    const input: StoredMedia = { objectId: stored.objectId, name, mediaType: file.mediaType, size: body.length };
    const params: MediaParams = { count: edit.count, ...(edit.size ? { size: edit.size } : {}) };
    return this.queue(principal, {
      operation: 'image',
      model: edit.model,
      prompt: edit.prompt,
      params: params as Prisma.InputJsonValue,
    }, input);
  }

  async transcribe(
    principal: SessionPrincipal,
    query: TranscriptionQuery,
    fileName: string,
    body: Buffer,
  ): Promise<MediaJobDto> {
    await this.models.requireTool(principal, 'audio');
    if (body.length > MAX_AUDIO_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds the size limit', { limitBytes: MAX_AUDIO_BYTES });
    }
    const seconds = wavSeconds(body);
    if (seconds === null) {
      throw new AppError(415, 'UNSUPPORTED_AUDIO', 'Upload a WAV recording; its length must be measurable');
    }
    const name = sanitizeFileName(fileName);
    const audio = { data: body, mediaType: 'audio/wav' };
    const params: MediaParams = { durationSeconds: seconds, ...(query.language ? { language: query.language } : {}) };
    await this.gateway.estimateMedia(
      { type: 'transcription', model: query.model, audio, durationSeconds: seconds },
      principal,
      'subscription',
    );
    const stored = await this.storage.put({ workspaceId: principal.workspaceId, area: 'media', name }, body, {
      contentType: 'audio/wav',
    });
    const input: StoredMedia = { objectId: stored.objectId, name, mediaType: 'audio/wav', size: body.length };
    return this.queue(principal, {
      operation: 'transcription',
      model: query.model,
      prompt: name,
      params: params as Prisma.InputJsonValue,
    }, input);
  }

  /**
   * A job whose worker died would stay "running" forever; it is shown as failed instead. Only the
   * job record changes: any hold belongs to billing, whose sweeper releases or parks it.
   */
  private async expireLost(principal: SessionPrincipal): Promise<void> {
    const before = (ms: number) => new Date(this.clock.now().getTime() - ms);
    await this.prisma.client.studioMediaJob.updateMany({
      where: {
        ...own(principal),
        OR: [
          { status: 'QUEUED', updatedAt: { lt: before(STALE_QUEUED_MS) } },
          { status: 'RUNNING', updatedAt: { lt: before(STALE_RUNNING_MS) } },
        ],
      },
      data: { status: 'FAILED', errorCode: 'WORKER_LOST' },
    });
  }

  async list(principal: SessionPrincipal, operation?: MediaOperationName): Promise<MediaJobDto[]> {
    await this.expireLost(principal);
    const rows = await this.prisma.client.studioMediaJob.findMany({
      where: { ...own(principal), ...(operation ? { operation } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_LISTED,
    });
    return rows.map(toJobDto);
  }

  /** A job that already reached the provider may still finish; its result is then kept. */
  async cancel(principal: SessionPrincipal, id: string): Promise<MediaJobDto> {
    await this.require(principal, id);
    await this.prisma.client.studioMediaJob.updateMany({
      where: { id, ...own(principal), status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED' },
    });
    return toJobDto(await this.require(principal, id));
  }

  async remove(principal: SessionPrincipal, id: string): Promise<{ id: string }> {
    await this.expireLost(principal);
    const row = await this.require(principal, id);
    const { count } = await this.prisma.client.studioMediaJob.deleteMany({
      where: { id, ...own(principal), status: { notIn: ['QUEUED', 'RUNNING'] } },
    });
    if (!count) throw AppError.conflict('JOB_STILL_RUNNING', 'Cancel the job before deleting it');
    for (const file of [...storedFiles(row), ...(row.input ? [row.input as unknown as StoredMedia] : [])]) {
      await this.discard(principal, file);
    }
    return { id };
  }

  async fileLink(principal: SessionPrincipal, id: string, index: number, inline: boolean): Promise<DownloadLinkDto> {
    const file = storedFiles(await this.require(principal, id))[index];
    if (!file) throw AppError.notFound('File not found');
    return this.links.create(principal, {
      ref: { workspaceId: principal.workspaceId, area: 'media', objectId: file.objectId },
      fileName: file.name,
      contentType: file.mediaType,
      disposition: inline ? 'inline' : 'attachment',
    });
  }

  private async require(principal: SessionPrincipal, id: string): Promise<StudioMediaJob> {
    const row = await this.prisma.client.studioMediaJob.findFirst({ where: { id, ...own(principal) } });
    if (!row) throw AppError.notFound();
    return row;
  }

  /** `upload` is already stored: without a row nobody could see or delete it, so it goes with a failed write. */
  private async queue(
    principal: SessionPrincipal,
    data: Pick<Prisma.StudioMediaJobUncheckedCreateInput, 'operation' | 'model' | 'prompt' | 'params'>,
    upload?: StoredMedia,
  ): Promise<MediaJobDto> {
    let row: StudioMediaJob;
    try {
      row = await this.prisma.client.studioMediaJob.create({
        data: {
          ...data,
          ...(upload ? { input: upload as unknown as Prisma.InputJsonValue } : {}),
          ...own(principal),
          updatedAt: this.clock.now(),
        },
      });
    } catch (error) {
      if (upload) await this.discard(principal, upload);
      throw error;
    }
    try {
      // One attempt: an automatic retry could bill the same generation twice.
      await this.jobs.enqueue(MEDIA_JOB, { workspaceId: row.workspaceId, payload: { jobId: row.id } }, { attempts: 1 });
    } catch (error) {
      // No worker will take it. If this write fails too, the job is shown as lost later.
      await this.prisma.client.studioMediaJob
        .updateMany({ where: { id: row.id, status: 'QUEUED' }, data: { status: 'FAILED', errorCode: 'NOT_QUEUED' } })
        .catch(() => undefined);
      throw error;
    }
    return toJobDto(row);
  }

  /** Never throws: the failure that led here is the one to report. */
  private async discard(principal: SessionPrincipal, file: StoredMedia): Promise<void> {
    try {
      await this.storage.delete({ workspaceId: principal.workspaceId, area: 'media', objectId: file.objectId }, principal);
    } catch (error) {
      this.logger.error(`could not delete object ${file.objectId}: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
}

const own = (principal: SessionPrincipal) => ({ workspaceId: principal.workspaceId, userId: principal.userId });

function toRequest(input: MediaRequestInput): CanonicalMediaRequest {
  switch (input.type) {
    case 'image':
      return { type: 'image', model: input.model, prompt: input.prompt, count: input.count, ...(input.size ? { size: input.size } : {}) };
    case 'speech':
      return { type: 'speech', model: input.model, text: input.text, ...(input.voice ? { voice: input.voice } : {}) };
    case 'video':
      return {
        type: 'video',
        model: input.model,
        prompt: input.prompt,
        durationSeconds: input.durationSeconds,
        ...(input.size ? { size: input.size } : {}),
      };
  }
}

export function storedFiles(row: Pick<StudioMediaJob, 'files'>): StoredMedia[] {
  return Array.isArray(row.files) ? (row.files as unknown as StoredMedia[]) : [];
}

function toJobDto(row: StudioMediaJob): MediaJobDto {
  return {
    id: row.id,
    operation: row.operation as MediaOperationName,
    model: row.model,
    prompt: row.prompt,
    status: row.status,
    progress: row.progress,
    demo: row.demo,
    files: storedFiles(row).map(({ name, mediaType, size }, index) => ({ index, name, mediaType, size })),
    text: row.text,
    errorCode: row.errorCode,
    charged: row.chargedNanoUsd === null ? null : formatNanoUsd(row.chargedNanoUsd),
    createdAt: row.createdAt.toISOString(),
  };
}
