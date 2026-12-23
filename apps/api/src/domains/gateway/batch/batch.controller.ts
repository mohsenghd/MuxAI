import { Readable } from 'node:stream';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { ApiKeyPrincipal } from '@muxai/contracts';
import { ApiKeyAuth, CurrentPrincipal } from '../../../common/auth/decorators.ts';
import { OpenAiErrorFilter } from '../dialect-errors.ts';
import { BatchService } from './batch.service.ts';

/**
 * Asynchronous requests. MuxAI's own shape: the requests are sent inline instead of as an uploaded file,
 * and results are read as JSON lines. A batch is visible to the key that created it only.
 * `Idempotency-Key`: a repeated POST of the same API key answers with the first batch.
 */
@ApiKeyAuth()
@UseFilters(OpenAiErrorFilter)
@Controller('v1/batches')
export class BatchController {
  constructor(private readonly batches: BatchService) {}

  @Post()
  @HttpCode(200)
  create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: ApiKeyPrincipal,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    return this.batches.create(principal, body, idempotencyKey);
  }

  @Get()
  list(
    @Query() query: unknown,
    @CurrentPrincipal() principal: ApiKeyPrincipal,
  ): Promise<Record<string, unknown>> {
    return this.batches.list(principal, query);
  }

  @Get(':id')
  get(
    @Param('id') id: string,
    @CurrentPrincipal() principal: ApiKeyPrincipal,
  ): Promise<Record<string, unknown>> {
    return this.batches.get(principal, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @Param('id') id: string,
    @CurrentPrincipal() principal: ApiKeyPrincipal,
  ): Promise<Record<string, unknown>> {
    return this.batches.cancel(principal, id);
  }

  @Get(':id/results')
  async results(
    @Param('id') id: string,
    @CurrentPrincipal() principal: ApiKeyPrincipal,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const lines = await this.batches.results(principal, id);
    await reply
      .header('content-type', 'application/x-ndjson; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(Readable.from(lines));
  }
}
