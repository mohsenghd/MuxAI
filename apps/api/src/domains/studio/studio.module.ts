// Studio domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(TOKEN)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';
import { AssistantsService } from './assistants.service.ts';
import { AttachmentsService } from './attachments.service.ts';
import { DocumentsService } from './documents.service.ts';
import { StudioIngestJob } from './jobs/ingest.job.ts';
import { StudioMediaJobRunner } from './jobs/media.job.ts';
import { KnowledgeService } from './knowledge.service.ts';
import { MediaService } from './media.service.ts';
import { StudioPurgeService } from './purge.service.ts';
import { ChatService } from './chat.service.ts';
import { ConversationsService } from './conversations.service.ts';
import { StudioModelsService } from './models.service.ts';
import { StudioController } from './studio.controller.ts';

@Global()
@Module({
  imports: [],
  controllers: [StudioController],
  providers: [
    StudioModelsService,
    ConversationsService,
    AttachmentsService,
    ChatService,
    AssistantsService,
    DocumentsService,
    KnowledgeService,
    StudioIngestJob,
    MediaService,
    StudioMediaJobRunner,
    StudioPurgeService,
  ],
  exports: [],
})
export class StudioDomainModule {}
