import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  accessRequestsQuerySchema,
  activityQuerySchema,
  adminAuditQuerySchema,
  adminCreateWorkspaceRequestSchema,
  adminInvitationRequestSchema,
  adminUsersQuerySchema,
  adminWorkspacesQuerySchema,
  linkResellerRequestSchema,
  toggleRequestSchema,
  type AccessRequestDto,
  type AccessRequestsQuery,
  type ActivityQuery,
  type AdminAuditQuery,
  type AdminCreatedWorkspace,
  type AdminCreateWorkspaceRequest,
  type AdminInvitationRequest,
  type AdminUserDto,
  type AdminUsersQuery,
  type AdminWorkspaceDetailDto,
  type AdminWorkspaceDto,
  type AdminWorkspacesQuery,
  type ApiData,
  type ApiPage,
  type AuditEntryDto,
  type CreatedInvitation,
  type CreatedPasswordReset,
  type LinkResellerRequest,
  type PlatformActivityDto,
  type Principal,
  type ToggleRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireOperator, RequireSecondFactor } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { AccountService } from '../account/account.service.ts';
import { ActivityService } from '../activity/activity.service.ts';
import { AuditQueryService } from '../audit/audit-query.service.ts';
import { AccessRequestService } from '../public/access-request.service.ts';
import { AdminService } from './admin.service.ts';

@RequireOperator()
@Controller('api/admin')
export class AdminIdentityController {
  constructor(
    private readonly admin: AdminService,
    private readonly account: AccountService,
    private readonly audit: AuditQueryService,
    private readonly accessRequests: AccessRequestService,
    private readonly activity: ActivityService,
  ) {}

  @Get('activity')
  async getActivity(
    @Query(new ZodPipe(activityQuerySchema)) query: ActivityQuery,
  ): Promise<ApiData<PlatformActivityDto>> {
    return { data: await this.activity.platformActivity(query) };
  }

  @Get('workspaces')
  listWorkspaces(
    @Query(new ZodPipe(adminWorkspacesQuerySchema)) query: AdminWorkspacesQuery,
  ): Promise<ApiPage<AdminWorkspaceDto>> {
    return this.admin.listWorkspaces(query);
  }

  @Post('workspaces')
  async createWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(adminCreateWorkspaceRequestSchema)) body: AdminCreateWorkspaceRequest,
  ): Promise<ApiData<AdminCreatedWorkspace>> {
    return { data: await this.admin.createWorkspace(asSession(principal), body) };
  }

  @Get('workspaces/:id')
  async getWorkspace(@Param('id') id: string): Promise<ApiData<AdminWorkspaceDetailDto>> {
    return { data: await this.admin.getWorkspace(id) };
  }

  @Post('workspaces/:id/suspend')
  @HttpCode(200)
  async suspend(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<AdminWorkspaceDto>> {
    return { data: await this.admin.setWorkspaceStatus(asSession(principal), id, 'SUSPENDED') };
  }

  /** Gives the people of the workspace the access to its money back. */
  @RequireSecondFactor()
  @Post('workspaces/:id/reactivate')
  @HttpCode(200)
  async reactivate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<AdminWorkspaceDto>> {
    return { data: await this.admin.setWorkspaceStatus(asSession(principal), id, 'ACTIVE') };
  }

  @Post('workspaces/:id/reseller')
  @HttpCode(200)
  async setReseller(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(toggleRequestSchema)) body: ToggleRequest,
  ): Promise<ApiData<AdminWorkspaceDto>> {
    return { data: await this.admin.setReseller(asSession(principal), id, body.enabled) };
  }

  /** Hands the workspace over: its prices, and the first admin while it has no member. */
  @RequireSecondFactor()
  @Post('workspaces/:id/link-reseller')
  @HttpCode(200)
  async linkReseller(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(linkResellerRequestSchema)) body: LinkResellerRequest,
  ): Promise<ApiData<AdminWorkspaceDto>> {
    return { data: await this.admin.linkReseller(asSession(principal), id, body.resellerWorkspaceId) };
  }

  @Post('workspaces/:id/unlink-reseller')
  @HttpCode(200)
  async unlinkReseller(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<AdminWorkspaceDto>> {
    return { data: await this.admin.unlinkReseller(asSession(principal), id) };
  }

  @RequireSecondFactor()
  @Post('workspaces/:id/admin-invitation')
  async inviteAdmin(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(adminInvitationRequestSchema)) body: AdminInvitationRequest,
  ): Promise<ApiData<CreatedInvitation>> {
    return { data: await this.admin.inviteAdmin(asSession(principal), id, body.email) };
  }

  @Get('users')
  listUsers(@Query(new ZodPipe(adminUsersQuerySchema)) query: AdminUsersQuery): Promise<ApiPage<AdminUserDto>> {
    return this.admin.listUsers(query);
  }

  /** Operator rights would let somebody else do what the factor protects; taking them away is free. */
  @RequireSecondFactor((body) => (body as { enabled?: unknown } | undefined)?.enabled !== false)
  @Post('users/:id/operator')
  @HttpCode(200)
  async setOperator(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(toggleRequestSchema)) body: ToggleRequest,
  ): Promise<ApiData<AdminUserDto>> {
    return { data: await this.admin.setOperator(asSession(principal), id, body.enabled) };
  }

  @RequireSecondFactor()
  @Post('users/:id/second-factor/reset')
  @HttpCode(200)
  async resetSecondFactor(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<AdminUserDto>> {
    return { data: await this.admin.resetSecondFactor(asSession(principal), id) };
  }

  @RequireSecondFactor()
  @Post('users/:id/password-reset')
  async issueReset(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<CreatedPasswordReset>> {
    return { data: await this.account.createResetLink(asSession(principal), id) };
  }

  @Get('audit')
  listAudit(@Query(new ZodPipe(adminAuditQuerySchema)) query: AdminAuditQuery): Promise<ApiPage<AuditEntryDto>> {
    return this.audit.listAll(query);
  }

  @Get('access-requests')
  listAccessRequests(
    @Query(new ZodPipe(accessRequestsQuerySchema)) query: AccessRequestsQuery,
  ): Promise<ApiPage<AccessRequestDto>> {
    return this.accessRequests.list(query);
  }

  @Post('access-requests/:id/handle')
  @HttpCode(200)
  async handleAccessRequest(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<AccessRequestDto>> {
    return { data: await this.accessRequests.handle(asSession(principal), id) };
  }
}
