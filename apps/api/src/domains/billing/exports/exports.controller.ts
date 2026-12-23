import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  adminExportQuerySchema,
  exportKindSchema,
  exportQuerySchema,
  type AdminExportQuery,
  type ExportKind,
  type ExportQuery,
  type Principal,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireAdmin,
  RequireOperator,
  RequireReseller,
} from '../../../common/auth/decorators.ts';
import { sendFile } from '../../../common/downloads/send-file.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { ExportsService, type CsvFile } from './exports.service.ts';

const rangeOf = (query: ExportQuery) => ({
  from: query.from ? new Date(query.from) : undefined,
  to: query.to ? new Date(query.to) : undefined,
});

function send(reply: FastifyReply, file: CsvFile): void {
  void sendFile(reply, { ...file, contentType: 'text/csv; charset=utf-8' });
}

@Controller('api')
export class ExportsController {
  constructor(private readonly exports: ExportsService) {}

  @RequireAdmin()
  @Get('billing/exports/:kind')
  async workspace(
    @CurrentPrincipal() principal: Principal,
    @Param('kind', new ZodPipe(exportKindSchema)) kind: ExportKind,
    @Query(new ZodPipe(exportQuerySchema)) query: ExportQuery,
    @Res() reply: FastifyReply,
  ) {
    send(reply, await this.exports.forWorkspace(asSession(principal), kind, rangeOf(query)));
  }

  @RequireReseller()
  @Get('reseller/credit/customers/:id/exports/:kind')
  async reseller(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('kind', new ZodPipe(exportKindSchema)) kind: ExportKind,
    @Query(new ZodPipe(exportQuerySchema)) query: ExportQuery,
    @Res() reply: FastifyReply,
  ) {
    send(reply, await this.exports.forReseller(asSession(principal), id, kind, rangeOf(query)));
  }

  @RequireOperator()
  @Get('admin/billing/exports/:kind')
  async operator(
    @CurrentPrincipal() principal: Principal,
    @Param('kind', new ZodPipe(exportKindSchema)) kind: ExportKind,
    @Query(new ZodPipe(adminExportQuerySchema)) query: AdminExportQuery,
    @Res() reply: FastifyReply,
  ) {
    const workspaceId = query.workspaceId ?? null;
    send(
      reply,
      await this.exports.forOperator(asSession(principal), kind, rangeOf(query), workspaceId),
    );
  }
}
