// Removes Studio data of a deleted workspace or user. Every step is a delete, so a repeated
// announcement does nothing.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { EVENT_BUS, STORAGE_PORT } from '@muxai/contracts';
import type { EventBus, SessionPrincipal, StoragePort } from '@muxai/contracts';
import { PrismaService } from '../../common/prisma.service.ts';

interface StoredFile {
  workspaceId: string;
  objectId: string;
  area: 'documents' | 'media';
}

@Injectable()
export class StudioPurgeService implements OnModuleInit {
  private readonly logger = new Logger('StudioPurge');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  onModuleInit(): void {
    this.events.subscribe('workspace.deleted', (event) => this.workspace(event.workspaceId));
    this.events.subscribe('user.deleted', (event) => this.user(event.userId));
  }

  async workspace(workspaceId: string): Promise<void> {
    if (!workspaceId) return;
    const db = this.prisma.client;
    const where = { workspaceId };
    const [attachments, documents, media] = await Promise.all([
      db.studioAttachment.findMany({ where, select: { workspaceId: true, objectId: true } }),
      db.studioDocument.findMany({ where, select: { workspaceId: true, objectId: true } }),
      db.studioMediaJob.findMany({ where, select: { workspaceId: true, files: true, input: true } }),
    ]);
    // Files first: if this stops half-way, the rows are still there to find them again.
    await this.deleteFiles([...inDocuments(attachments), ...inDocuments(documents), ...inMedia(media)]);
    await db.studioConversation.deleteMany({ where });
    await db.studioAssistant.deleteMany({ where });
    await db.studioDocument.deleteMany({ where });
    await db.studioMediaJob.deleteMany({ where });
  }

  /** Everything private to the user. What they shared belongs to the workspace and stays. */
  async user(userId: string): Promise<void> {
    if (!userId) return;
    const db = this.prisma.client;
    const own = { ownerUserId: userId, visibility: 'PRIVATE' as const };
    const [attachments, documents, media] = await Promise.all([
      db.studioAttachment.findMany({ where: { userId }, select: { workspaceId: true, objectId: true } }),
      db.studioDocument.findMany({ where: own, select: { workspaceId: true, objectId: true } }),
      db.studioMediaJob.findMany({ where: { userId }, select: { workspaceId: true, files: true, input: true } }),
    ]);
    await this.deleteFiles([...inDocuments(attachments), ...inDocuments(documents), ...inMedia(media)]);
    await db.studioConversation.deleteMany({ where: { userId } });
    await db.studioAssistant.deleteMany({ where: own });
    await db.studioDocument.deleteMany({ where: own });
    await db.studioMediaJob.deleteMany({ where: { userId } });
  }

  private async deleteFiles(files: StoredFile[]): Promise<void> {
    for (const file of files) {
      // StoragePort only deletes within the caller's workspace; this is the owning one.
      const owner: SessionPrincipal = {
        kind: 'session',
        userId: 'system',
        sessionId: 'studio-purge',
        workspaceId: file.workspaceId,
        role: 'ADMIN',
        isPlatformOperator: false,
        workspaceIsReseller: false,
      };
      try {
        await this.storage.delete(file, owner);
      } catch (error) {
        this.logger.warn(`could not delete object ${file.objectId}: ${error instanceof Error ? error.name : 'error'}`);
      }
    }
  }
}

const inDocuments = (rows: { workspaceId: string; objectId: string }[]): StoredFile[] =>
  rows.map((row) => ({ workspaceId: row.workspaceId, objectId: row.objectId, area: 'documents' }));

function inMedia(rows: { workspaceId: string; files: unknown; input: unknown }[]): StoredFile[] {
  return rows.flatMap((row) => {
    const stored = [...(Array.isArray(row.files) ? row.files : []), row.input] as ({ objectId?: unknown } | null)[];
    return stored.flatMap((file): StoredFile[] =>
      typeof file?.objectId === 'string' ? [{ workspaceId: row.workspaceId, objectId: file.objectId, area: 'media' }] : [],
    );
  });
}
