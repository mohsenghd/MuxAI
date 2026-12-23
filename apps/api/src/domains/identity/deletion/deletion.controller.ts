import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  confirmUserDeletionSchema,
  confirmWorkspaceDeletionSchema,
  deleteAccountRequestSchema,
  deletionRequestsQuerySchema,
  requestWorkspaceDeletionSchema,
  type ApiData,
  type ApiPage,
  type ConfirmUserDeletion,
  type ConfirmWorkspaceDeletion,
  type DeleteAccountRequest,
  type DeletionRequestsQuery,
  type Principal,
  type RequestWorkspaceDeletion,
  type WorkspaceDeletionDto,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireAdmin,
  RequireOperator,
  WorkspaceOptional,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { clientInfo } from '../auth/client-info.ts';
import { SessionCookies } from '../auth/session-cookies.ts';
import { DeletionService } from './deletion.service.ts';

@Controller('api/me/delete')
export class AccountDeletionController {
  constructor(
    private readonly deletion: DeletionService,
    private readonly cookies: SessionCookies,
  ) {}

  @WorkspaceOptional()
  @Post()
  @HttpCode(200)
  async deleteAccount(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(deleteAccountRequestSchema)) body: DeleteAccountRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ApiData<{ ok: true }>> {
    await this.deletion.deleteOwnAccount(asSession(principal), body.password, clientInfo(request));
    this.cookies.clear(reply);
    return { data: { ok: true } };
  }
}

@RequireAdmin()
@Controller('api/workspaces/current/deletion')
export class WorkspaceDeletionController {
  constructor(private readonly deletion: DeletionService) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal): Promise<ApiData<WorkspaceDeletionDto | null>> {
    return { data: await this.deletion.getOpenRequest(principal.workspaceId) };
  }

  @Post()
  async request(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(requestWorkspaceDeletionSchema)) body: RequestWorkspaceDeletion,
  ): Promise<ApiData<WorkspaceDeletionDto>> {
    return { data: await this.deletion.requestWorkspaceDeletion(asSession(principal), body.confirmName) };
  }

  @Delete()
  async cancel(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ ok: true }>> {
    await this.deletion.cancelWorkspaceDeletion(asSession(principal));
    return { data: { ok: true } };
  }
}

@RequireOperator()
@Controller('api/admin')
export class AdminDeletionController {
  constructor(private readonly deletion: DeletionService) {}

  @Get('deletion-requests')
  list(
    @Query(new ZodPipe(deletionRequestsQuerySchema)) query: DeletionRequestsQuery,
  ): Promise<ApiPage<WorkspaceDeletionDto>> {
    return this.deletion.listRequests(query);
  }

  @Post('workspaces/:id/delete')
  @HttpCode(200)
  async deleteWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(confirmWorkspaceDeletionSchema)) body: ConfirmWorkspaceDeletion,
  ): Promise<ApiData<WorkspaceDeletionDto>> {
    return { data: await this.deletion.deleteWorkspace(asSession(principal), id, body) };
  }

  @Post('users/:id/delete')
  @HttpCode(200)
  async deleteUser(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(confirmUserDeletionSchema)) body: ConfirmUserDeletion,
  ): Promise<ApiData<{ ok: true }>> {
    await this.deletion.deleteUserAsOperator(asSession(principal), id, body.confirmEmail);
    return { data: { ok: true } };
  }
}
