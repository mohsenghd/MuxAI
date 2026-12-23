// Indexes one knowledge base document: read, extract, split, embed (billed to the uploader's
// allowance), store. A file without text is reported as such; a partial index is never READY.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { DIRECTORY_PORT, JOB_REGISTRY, STORAGE_PORT } from '@muxai/contracts';
import type { DirectoryPort, JobEnvelope, JobRegistry, StoragePort } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { StudioModelsService } from '../models.service.ts';
import { chunkPages } from '../chunking.ts';
import { INGEST_JOB, type IngestPayload } from '../documents.service.ts';
import { detectFile } from '../file-type.ts';
import { failureCode, jobPrincipal } from '../job-principal.ts';
import { KnowledgeService } from '../knowledge.service.ts';
import { extractPages } from '../text-extract.ts';

const MAX_DOCUMENT_CHARS = 500_000;
const BATCH = 16;

@Injectable()
export class StudioIngestJob implements OnModuleInit {
  private readonly logger = new Logger('StudioIngest');

  constructor(
    private readonly prisma: PrismaService,
    private readonly knowledge: KnowledgeService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    private readonly models: StudioModelsService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register<IngestPayload>(INGEST_JOB, (job) => this.run(job), { concurrency: 2 });
  }

  async run({ workspaceId, payload }: JobEnvelope<IngestPayload>): Promise<void> {
    if (!workspaceId) return;
    const where = { id: payload.documentId, workspaceId };
    const db = this.prisma.client;
    const claimed = await db.studioDocument.updateMany({
      where: { ...where, status: 'PENDING' },
      data: { status: 'PROCESSING' },
    });
    if (claimed.count === 0) return;
    const fail = async (status: 'FAILED' | 'NEEDS_OCR', errorCode: string): Promise<void> => {
      await db.studioDocument.updateMany({ where, data: { status, errorCode } });
    };

    try {
      const document = await db.studioDocument.findFirstOrThrow({ where });
      const principal = await jobPrincipal(this.directory, workspaceId, payload.userId);
      if (!principal) return await fail('FAILED', 'OWNER_NOT_ACTIVE');
      // The plan may have changed since the upload.
      await this.models.requireTool(principal, 'knowledge');

      const stream = await this.storage.getForWorkspace(
        { workspaceId, area: 'documents', objectId: document.objectId },
        workspaceId,
      );
      const parts: Buffer[] = [];
      for await (const part of stream) parts.push(Buffer.from(part));
      const body = Buffer.concat(parts);
      const file = detectFile(document.name, body);
      const pages = await extractPages(file, body);
      if (!pages) return await fail('FAILED', 'UNREADABLE_FILE');
      const passages = chunkPages(pages, file.kind === 'pdf');
      if (!passages.length) {
        return file.kind === 'pdf' ? await fail('NEEDS_OCR', 'NO_TEXT_LAYER') : await fail('FAILED', 'EMPTY_FILE');
      }
      if (pages.reduce((sum, page) => sum + page.length, 0) > MAX_DOCUMENT_CHARS) {
        return await fail('FAILED', 'DOCUMENT_TOO_LONG');
      }

      const model = await this.knowledge.embeddingModel(principal);
      const vectors: number[][] = [];
      for (let at = 0; at < passages.length; at += BATCH) {
        const batch = passages.slice(at, at + BATCH).map((p) => p.text);
        vectors.push(...(await this.knowledge.embed(principal, model.id, batch)));
      }
      // Fails as a whole if the document was deleted meanwhile (foreign key).
      await db.$transaction([
        db.studioChunk.deleteMany({ where: { documentId: document.id, workspaceId } }),
        db.studioChunk.createMany({
          data: passages.map((passage, position) => ({
            workspaceId,
            documentId: document.id,
            position,
            page: passage.page,
            text: passage.text,
            embedding: vectors[position] ?? [],
          })),
        }),
        db.studioDocument.updateMany({
          where,
          data: {
            status: 'READY',
            errorCode: null,
            chunkCount: passages.length,
            embeddingModel: model.id,
            demo: model.demo,
          },
        }),
      ]);
    } catch (error) {
      await fail('FAILED', failureCode(error));
      this.logger.warn(`document ${payload.documentId} was not indexed: ${failureCode(error)}`);
    }
  }
}
