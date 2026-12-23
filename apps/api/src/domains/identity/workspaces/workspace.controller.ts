import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  auditQuerySchema,
  createInvitationRequestSchema,
  pageQuerySchema,
  updateMemberRequestSchema,
  updateWorkspaceRequestSchema,
  type ApiData,
  type ApiPage,
  type AuditEntryDto,
  type AuditQuery,
  type CreatedInvitation,
  type CreateInvitationRequest,
  type InvitationDto,
  type MemberDto,
  type PageQuery,
  type Principal,
  type UpdateMemberRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDto,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { AuditQueryService } from '../audit/audit-query.service.ts';
import { InvitationService } from '../invitations/invitation.service.ts';
import { MemberService } from './member.service.ts';
import { WorkspaceService } from './workspace.service.ts';

/** Readable by every active member. */
@Controller('api/workspaces/current')
export class WorkspaceController {
  constructor(private readonly workspaces: WorkspaceService) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal): Promise<ApiData<WorkspaceDto>> {
    return { data: await this.workspaces.get(principal.workspaceId) };
  }
}

@RequireAdmin()
@Controller('api/workspaces/current')
export class WorkspaceAdminController {
  constructor(
    private readonly workspaces: WorkspaceService,
    private readonly members: MemberService,
    private readonly invitations: InvitationService,
    private readonly audit: AuditQueryService,
  ) {}

  @Patch()
  async update(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(updateWorkspaceRequestSchema)) body: UpdateWorkspaceRequest,
  ): Promise<ApiData<WorkspaceDto>> {
    return { data: await this.workspaces.update(principal.workspaceId, asSession(principal), body) };
  }

  @Get('members')
  async listMembers(@CurrentPrincipal() principal: Principal): Promise<ApiData<MemberDto[]>> {
    return { data: await this.members.list(principal.workspaceId) };
  }

  @Patch('members/:userId')
  async updateMember(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
    @Body(new ZodPipe(updateMemberRequestSchema)) body: UpdateMemberRequest,
  ): Promise<ApiData<MemberDto>> {
    return { data: await this.members.update(principal.workspaceId, asSession(principal), userId, body) };
  }

  @Post('members/:userId/suspend')
  @HttpCode(200)
  async suspend(@CurrentPrincipal() principal: Principal, @Param('userId') userId: string): Promise<ApiData<MemberDto>> {
    return { data: await this.members.setStatus(principal.workspaceId, asSession(principal), userId, 'SUSPENDED') };
  }

  @Post('members/:userId/reactivate')
  @HttpCode(200)
  async reactivate(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
  ): Promise<ApiData<MemberDto>> {
    return { data: await this.members.setStatus(principal.workspaceId, asSession(principal), userId, 'ACTIVE') };
  }

  @Delete('members/:userId')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
  ): Promise<ApiData<{ ok: true }>> {
    await this.members.remove(principal.workspaceId, asSession(principal), userId);
    return { data: { ok: true } };
  }

  @Get('invitations')
  listInvitations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<InvitationDto>> {
    return this.invitations.list(principal.workspaceId, query);
  }

  @Post('invitations')
  async invite(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createInvitationRequestSchema)) body: CreateInvitationRequest,
  ): Promise<ApiData<CreatedInvitation>> {
    return { data: await this.invitations.create(principal.workspaceId, asSession(principal), body) };
  }

  @Post('invitations/:id/resend')
  @HttpCode(200)
  async resend(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<CreatedInvitation>> {
    return { data: await this.invitations.resend(principal.workspaceId, asSession(principal), id) };
  }

  @Post('invitations/:id/revoke')
  @HttpCode(200)
  async revoke(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<InvitationDto>> {
    return { data: await this.invitations.revoke(principal.workspaceId, asSession(principal), id) };
  }

  @Get('audit')
  listAudit(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(auditQuerySchema)) query: AuditQuery,
  ): Promise<ApiPage<AuditEntryDto>> {
    return this.audit.listForWorkspace(principal.workspaceId, query);
  }
}
