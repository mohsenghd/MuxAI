// Studio domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(TOKEN)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';
import { AttachmentsService } from './attachments.service.ts';
import { ChatService } from './chat.service.ts';
import { ConversationsService } from './conversations.service.ts';
import { StudioModelsService } from './models.service.ts';
import { StudioController } from './studio.controller.ts';

@Global()
@Module({
  imports: [],
  controllers: [StudioController],
  providers: [StudioModelsService, ConversationsService, AttachmentsService, ChatService],
  exports: [],
})
export class StudioDomainModule {}
