// Knowledge base documents: private storage, type checked by content, indexed by a worker job.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, JOB_REGISTRY, MAX_DOCUMENT_BYTES, STORAGE_PORT } from '@muxai/contracts';
import type { DocumentDto, DownloadLinkDto, JobRegistry, SessionPrincipal, StoragePort, Visibility } from '@muxai/contracts';
import type { StudioDocument } from '@muxai/database';
import { DownloadLinks } from '../../common/downloads/download-links.service.ts';
import { PrismaService } from '../../common/prisma.service.ts';
import { sanitizeFileName } from '../../common/storage/local-storage.ts';
import { mayManage, readableBy } from './access.ts';
import { detectFile } from './file-type.ts';
import { StudioModelsService } from './models.service.ts';

export const INGEST_JOB = 'studio.ingest';
/** A document still "processing" after this belongs to a worker that died. */
export const STALE_INGEST_MS = 10 * 60_000;
const MAX_DOCUMENTS_LISTED = 200;

export interface IngestPayload {
  documentId: string;
  userId: string;
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger('StudioDocuments');

  constructor(
    private readonly prisma: PrismaService,
    private readonly links: DownloadLinks,
    private readonly models: StudioModelsService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
  ) {}

  async list(principal: SessionPrincipal): Promise<DocumentDto[]> {
    const rows = await this.prisma.client.studioDocument.findMany({
      where: readableBy(principal),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_DOCUMENTS_LISTED,
    });
    return rows.map((row) => toDocumentDto(row, principal));
  }

  async upload(
    principal: SessionPrincipal,
    fileName: string,
    body: Buffer,
    visibility: Visibility,
  ): Promise<DocumentDto> {
    await this.models.requireTool(principal, 'knowledge');
    const name = sanitizeFileName(fileName);
    if (body.length === 0) throw AppError.badRequest('EMPTY_FILE', 'The file is empty');
    const file = detectFile(name, body);
    if (file.kind === 'image') {
      throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'The knowledge base takes PDF, TXT and Markdown files');
    }
    if (body.length > MAX_DOCUMENT_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds the size limit', { limitBytes: MAX_DOCUMENT_BYTES });
    }
    const stored = await this.storage.put(
      { workspaceId: principal.workspaceId, area: 'documents', name },
      body,
      { contentType: file.mediaType },
    );
    let row: StudioDocument;
    try {
      row = await this.prisma.client.studioDocument.create({
        data: {
          workspaceId: principal.workspaceId,
          ownerUserId: principal.userId,
          visibility,
          name,
          mediaType: file.mediaType,
          size: body.length,
          objectId: stored.objectId,
        },
      });
    } catch (error) {
      await this.storage.delete(stored, principal);
      throw error;
    }
    await this.enqueue(row, principal);
    return toDocumentDto(row, principal);
  }

  /** Indexing again is billed again, so only a document that is not indexed can be retried. */
  async retry(principal: SessionPrincipal, id: string): Promise<DocumentDto> {
    const row = await this.manageable(principal, id);
    await this.models.requireTool(principal, 'knowledge');
    const { count } = await this.prisma.client.studioDocument.updateMany({
      where: {
        id,
        workspaceId: principal.workspaceId,
        OR: [
          { status: { in: ['FAILED', 'PENDING'] } },
          { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - STALE_INGEST_MS) } },
        ],
      },
      data: { status: 'PENDING', errorCode: null },
    });
    if (count === 0) throw AppError.conflict('DOCUMENT_NOT_RETRYABLE', 'This document cannot be indexed again');
    await this.enqueue(row, principal);
    return toDocumentDto({ ...row, status: 'PENDING', errorCode: null }, principal);
  }

  async share(principal: SessionPrincipal, id: string, visibility: Visibility): Promise<DocumentDto> {
    const row = await this.manageable(principal, id);
    const updated = await this.prisma.client.studioDocument.update({
      where: { id: row.id, workspaceId: principal.workspaceId },
      data: { visibility },
    });
    return toDocumentDto(updated, principal);
  }

  /** Hard delete: the row, its passages (cascade) and the stored file. */
  async remove(principal: SessionPrincipal, id: string): Promise<{ id: string }> {
    const row = await this.manageable(principal, id);
    await this.prisma.client.studioDocument.deleteMany({ where: { id: row.id, workspaceId: principal.workspaceId } });
    try {
      await this.storage.delete(
        { workspaceId: principal.workspaceId, area: 'documents', objectId: row.objectId },
        principal,
      );
    } catch (error) {
      this.logger.error(`could not delete object ${row.objectId}: ${error instanceof Error ? error.name : 'error'}`);
    }
    return { id };
  }

  /** A short-lived link bound to this member's session. */
  async downloadLink(principal: SessionPrincipal, id: string): Promise<DownloadLinkDto> {
    const row = await this.prisma.client.studioDocument.findFirst({ where: { id, ...readableBy(principal) } });
    if (!row) throw AppError.notFound();
    return this.links.create(principal, {
      ref: { workspaceId: principal.workspaceId, area: 'documents', objectId: row.objectId },
      fileName: row.name,
      contentType: row.mediaType,
    });
  }

  private async manageable(principal: SessionPrincipal, id: string): Promise<StudioDocument> {
    const row = await this.prisma.client.studioDocument.findFirst({ where: { id, ...readableBy(principal) } });
    if (!row) throw AppError.notFound();
    if (!mayManage(principal, row)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owner or a workspace admin may change this');
    }
    return row;
  }

  private async enqueue(row: StudioDocument, principal: SessionPrincipal): Promise<void> {
    // One attempt: an automatic retry would bill the same document twice.
    await this.jobs.enqueue<IngestPayload>(
      INGEST_JOB,
      { workspaceId: row.workspaceId, payload: { documentId: row.id, userId: principal.userId } },
      { attempts: 1, dedupeKey: `${INGEST_JOB}:${row.id}` },
    );
  }
}

export function toDocumentDto(row: StudioDocument, principal: SessionPrincipal): DocumentDto {
  return {
    id: row.id,
    name: row.name,
    mediaType: row.mediaType,
    size: row.size,
    visibility: row.visibility,
    status: row.status,
    errorCode: row.errorCode,
    chunkCount: row.chunkCount,
    demo: row.demo,
    canManage: mayManage(principal, row),
    createdAt: row.createdAt.toISOString(),
  };
}
