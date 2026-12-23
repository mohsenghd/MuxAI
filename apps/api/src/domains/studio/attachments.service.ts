// Chat attachments: private storage through StoragePort, type checked by content, text extracted
// on upload. A file without extractable text is reported as such, never silently sent empty.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppError,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  MAX_EXTRACTED_CHARS,
  MAX_IMAGE_BYTES,
  STORAGE_PORT,
} from '@muxai/contracts';
import type { AttachmentDto, AttachmentStatus, SessionPrincipal, StoragePort } from '@muxai/contracts';
import type { StudioAttachment } from '@muxai/database';
import { extractText, getDocumentProxy } from 'unpdf';
import { PrismaService } from '../../common/prisma.service.ts';
import { sanitizeFileName } from '../../common/storage/local-storage.ts';
import { decodeText, detectFile, type DetectedFile } from './file-type.ts';
import { toAttachmentDto } from './mappers.ts';

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger('StudioAttachments');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  async upload(
    principal: SessionPrincipal,
    conversationId: string,
    fileName: string,
    body: Buffer,
  ): Promise<AttachmentDto> {
    const owner = { workspaceId: principal.workspaceId, userId: principal.userId };
    const conversation = await this.prisma.client.studioConversation.findFirst({
      where: { id: conversationId, ...owner },
      select: { id: true },
    });
    if (!conversation) throw AppError.notFound();
    const pending = await this.prisma.client.studioAttachment.count({
      where: { conversationId, messageId: null, ...owner },
    });
    if (pending >= MAX_ATTACHMENTS_PER_MESSAGE) {
      throw AppError.badRequest('TOO_MANY_ATTACHMENTS', 'Too many attachments for one message', {
        limit: MAX_ATTACHMENTS_PER_MESSAGE,
      });
    }

    const name = sanitizeFileName(fileName);
    if (body.length === 0) throw AppError.badRequest('EMPTY_FILE', 'The file is empty');
    const file = detectFile(name, body);
    const limit = file.kind === 'image' ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
    if (body.length > limit) {
      throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds the size limit', { limitBytes: limit });
    }
    const { status, text } = await this.extract(file, body);

    const stored = await this.storage.put(
      { workspaceId: principal.workspaceId, area: 'documents', name },
      body,
      { contentType: file.mediaType },
    );
    try {
      const row = await this.prisma.client.studioAttachment.create({
        data: {
          ...owner,
          conversationId,
          objectId: stored.objectId,
          name,
          mediaType: file.mediaType,
          size: body.length,
          textStatus: status,
          extractedText: text,
        },
      });
      return toAttachmentDto(row);
    } catch (error) {
      await this.storage.delete(stored, principal);
      throw error;
    }
  }

  /** Only an attachment that has not been sent can be removed on its own. */
  async remove(principal: SessionPrincipal, id: string): Promise<{ id: string }> {
    const where = { id, workspaceId: principal.workspaceId, userId: principal.userId, messageId: null };
    const row = await this.prisma.client.studioAttachment.findFirst({ where });
    if (!row) throw AppError.notFound();
    await this.prisma.client.studioAttachment.deleteMany({ where });
    await this.deleteObjects(principal, [row]);
    return { id };
  }

  async deleteObjects(principal: SessionPrincipal, rows: Pick<StudioAttachment, 'objectId'>[]): Promise<void> {
    for (const row of rows) {
      try {
        await this.storage.delete(
          { workspaceId: principal.workspaceId, area: 'documents', objectId: row.objectId },
          principal,
        );
      } catch (error) {
        this.logger.error(`could not delete object ${row.objectId}: ${error instanceof Error ? error.name : 'error'}`);
      }
    }
  }

  async read(workspaceId: string, objectId: string): Promise<Buffer> {
    const stream = await this.storage.getForWorkspace({ workspaceId, area: 'documents', objectId }, workspaceId);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  private async extract(file: DetectedFile, body: Buffer): Promise<{ status: AttachmentStatus; text: string | null }> {
    if (file.kind === 'image') return { status: 'IMAGE', text: null };
    let text: string;
    if (file.kind === 'text') {
      text = decodeText(body) ?? '';
    } else {
      try {
        const document = await getDocumentProxy(new Uint8Array(body));
        text = (await extractText(document, { mergePages: true })).text;
      } catch {
        return { status: 'FAILED', text: null };
      }
    }
    text = text.replaceAll('\u0000', '').trim();
    if (!text) return { status: file.kind === 'pdf' ? 'NEEDS_OCR' : 'FAILED', text: null };
    if (text.length > MAX_EXTRACTED_CHARS) {
      // Refused rather than truncated: a cut document would be answered as if it were whole.
      throw new AppError(413, 'DOCUMENT_TOO_LONG', 'The document has too much text for a chat attachment', {
        limitChars: MAX_EXTRACTED_CHARS,
      });
    }
    return { status: 'EXTRACTED', text };
  }
}
