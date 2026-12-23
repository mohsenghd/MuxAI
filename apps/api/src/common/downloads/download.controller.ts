import { Controller, Get, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Principal } from '@muxai/contracts';
import { asSession, CurrentPrincipal, WorkspaceOptional } from '../auth/decorators.ts';
import { ZodPipe } from '../http/zod.pipe.ts';
import { DownloadLinks } from './download-links.service.ts';
import { sendFile } from './send-file.ts';

@Controller('api/downloads')
export class DownloadController {
  constructor(private readonly links: DownloadLinks) {}

  /** Operators may have no workspace; the link itself is checked against the principal. */
  @WorkspaceOptional()
  @Get()
  async download(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(z.object({ token: z.string().min(1).max(4096) }))) { token }: { token: string },
    @Res() reply: FastifyReply,
  ): Promise<void> {
    await sendFile(reply, await this.links.open(asSession(principal), token));
  }
}
