// `/api/admin/supply/**`, inventory part. No response carries a credential.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import {
  agreementQuerySchema,
  approveAgreementSchema,
  createAgreementSchema,
  createQuotaGroupSchema,
  createSupplierSchema,
  createSupplyAccountSchema,
  createSupplyPlanSchema,
  createSupplyPoolSchema,
  createSupplyTermSchema,
  linkSupplyCredentialSchema,
  pageQuerySchema,
  quotaGroupQuerySchema,
  setAccountRoutingSchema,
  setPoolMemberSchema,
  setSupplyCredentialSchema,
  setWorkspaceProfileSchema,
  supplierQuerySchema,
  supplyAccountQuerySchema,
  supplyPlanQuerySchema,
  supplyPoolQuerySchema,
  supplyReasonSchema,
  transitionAccountSchema,
  updateAgreementSchema,
  updateQuotaGroupSchema,
  updateSupplierSchema,
  updateSupplyAccountSchema,
  updateSupplyPlanSchema,
  updateSupplyPoolSchema,
  createSupplyRenewalSchema,
  setInventorySettingsSchema,
  supplyBulkSchema,
  supplyImportSchema,
  supplyRenewalHistoryQuerySchema,
  supplyRenewalQuerySchema,
} from '@muxai/contracts';
import type { FastifyReply } from 'fastify';
import type {
  CreateSupplyRenewal,
  SetInventorySettings,
  SupplyBulk,
  SupplyBulkResultDto,
  SupplyImport,
  SupplyImportResultDto,
  SupplyInventorySettingsDto,
  SupplyRenewalDto,
  SupplyRenewalHistoryQuery,
  SupplyRenewalQuery,
  SupplyRenewalSummaryDto,
  AgreementQuery,
  ApiData,
  ApiPage,
  ApproveAgreement,
  CreateAgreement,
  CreateQuotaGroup,
  CreateSupplier,
  CreateSupplyAccount,
  CreateSupplyPlan,
  CreateSupplyPool,
  CreateSupplyTerm,
  LinkSupplyCredential,
  PageQuery,
  Principal,
  QuotaGroupQuery,
  SetAccountRouting,
  SetPoolMember,
  SetSupplyCredential,
  SetWorkspaceProfile,
  SupplierAgreementApprovalDto,
  SupplierAgreementDto,
  SupplierDto,
  SupplierQuery,
  SupplyAccountDto,
  SupplyAccountEventDto,
  SupplyAccountQuery,
  SupplyAccountServiceDto,
  SupplyCredentialDto,
  SupplyPlanDto,
  SupplyPlanQuery,
  SupplyPoolDto,
  SupplyPoolMemberDto,
  SupplyPoolQuery,
  SupplyQuotaGroupDto,
  SupplyQuotaRefreshDto,
  SupplyReason,
  SupplyTermDto,
  SupplyVerificationDto,
  SupplyWorkspaceProfileDto,
  TransitionAccount,
  UpdateAgreement,
  UpdateQuotaGroup,
  UpdateSupplier,
  UpdateSupplyAccount,
  UpdateSupplyPlan,
  UpdateSupplyPool,
} from '@muxai/contracts';
import {
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { sendFile } from '../../../common/downloads/send-file.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { AccountsService } from './accounts.service.ts';
import { AgreementsService } from './agreements.service.ts';
import { BulkService } from './bulk.service.ts';
import { CredentialsService } from './credentials.service.ts';
import { ExpiryService } from './expiry.service.ts';
import { ImportService } from './import.service.ts';
import { PoolsService } from './pools.service.ts';
import { RenewalsService } from './renewals.service.ts';
import { ServiceStatusService } from './service-status.service.ts';
import { SuppliersService } from './suppliers.service.ts';
import { TermsService } from './terms.service.ts';

/** Vouching for a credential that was not checked lets it into service. */
const attests = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && 'attestation' in body;
/** A transition to ACTIVE, of one account or as a bulk action. */
const activates = (body: unknown): boolean =>
  (body as { to?: unknown } | undefined)?.to === 'ACTIVE';
/** Bulk actions that put capacity into service; the others stop something or only warn. */
const startsInBulk = (body: unknown): boolean => {
  const { action } = (body ?? {}) as { action?: unknown };
  return action === 'enable_routing' || action === 'add_to_pool' || activates(body);
};
/** Puts a pool back into service or opens it to other workspaces. */
const opensPool = (body: unknown): boolean => {
  const { status, sharedOverflowAllowed, ...rest } = (body ?? {}) as Record<string, unknown>;
  return (
    ![undefined, 'PAUSED', 'ARCHIVED'].includes(status as string | undefined) ||
    ![undefined, false].includes(sharedOverflowAllowed as boolean | undefined) ||
    'authorizedWorkspaceIds' in rest ||
    'dedicatedWorkspaceId' in rest
  );
};

/** Suppliers. Operator only, like every controller in this file. */
@RequireOperator()
@Controller('api/admin/supply/suppliers')
export class SuppliersController {
  constructor(private readonly suppliers: SuppliersService) {}

  @Get()
  list(
    @Query(new ZodPipe(supplierQuerySchema)) query: SupplierQuery,
  ): Promise<ApiPage<SupplierDto>> {
    return this.suppliers.list(query);
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplierSchema)) input: CreateSupplier,
  ): Promise<ApiData<SupplierDto>> {
    return { data: await this.suppliers.create(principal, input) };
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<ApiData<SupplierDto>> {
    return { data: await this.suppliers.get(id) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateSupplierSchema)) input: UpdateSupplier,
  ): Promise<ApiData<SupplierDto>> {
    return { data: await this.suppliers.update(principal, id, input) };
  }
}

/** The suppliers' plans. */
@RequireOperator()
@Controller('api/admin/supply/plans')
export class SupplyPlansController {
  constructor(private readonly suppliers: SuppliersService) {}

  @Get()
  list(
    @Query(new ZodPipe(supplyPlanQuerySchema)) query: SupplyPlanQuery,
  ): Promise<ApiPage<SupplyPlanDto>> {
    return this.suppliers.listPlans(query);
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyPlanSchema)) input: CreateSupplyPlan,
  ): Promise<ApiData<SupplyPlanDto>> {
    return { data: await this.suppliers.createPlan(principal, input) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateSupplyPlanSchema)) input: UpdateSupplyPlan,
  ): Promise<ApiData<SupplyPlanDto>> {
    return { data: await this.suppliers.updatePlan(principal, id, input) };
  }
}

/** Commercial authorization. */
@RequireOperator()
@Controller('api/admin/supply/agreements')
export class SupplyAgreementsController {
  constructor(private readonly agreements: AgreementsService) {}

  @Get()
  list(
    @Query(new ZodPipe(agreementQuerySchema)) query: AgreementQuery,
  ): Promise<ApiPage<SupplierAgreementDto>> {
    return this.agreements.list(query);
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createAgreementSchema)) input: CreateAgreement,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.create(principal, input) };
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.get(id) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateAgreementSchema)) input: UpdateAgreement,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.update(principal, id, input) };
  }

  @Get(':id/approvals')
  async approvals(@Param('id') id: string): Promise<ApiData<SupplierAgreementApprovalDto[]>> {
    return { data: await this.agreements.approvals(id) };
  }

  @Post(':id/submit')
  @HttpCode(200)
  async submit(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.submit(principal, id) };
  }

  @RequireSecondFactor()
  @Post(':id/approve')
  @HttpCode(200)
  async approve(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(approveAgreementSchema)) input: ApproveAgreement,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.approve(principal, id, input) };
  }

  @Post(':id/suspend')
  @HttpCode(200)
  async suspend(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(supplyReasonSchema)) input: SupplyReason,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.suspend(principal, id, input.reason) };
  }

  @Post(':id/terminate')
  @HttpCode(200)
  async terminate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(supplyReasonSchema)) input: SupplyReason,
  ): Promise<ApiData<SupplierAgreementDto>> {
    return { data: await this.agreements.terminate(principal, id, input.reason) };
  }
}

/** Subscription accounts, their terms and write-only credentials. */
@RequireOperator()
@Controller('api/admin/supply/accounts')
export class SupplyAccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly terms: TermsService,
    private readonly credentials: CredentialsService,
    private readonly bulk: BulkService,
    private readonly files: ImportService,
    private readonly serviceStatus: ServiceStatusService,
  ) {}

  @Get()
  list(
    @Query(new ZodPipe(supplyAccountQuerySchema)) query: SupplyAccountQuery,
  ): Promise<ApiPage<SupplyAccountDto>> {
    return this.accounts.list(query);
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyAccountSchema)) input: CreateSupplyAccount,
  ): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.create(principal, input) };
  }

  @RequireSecondFactor(startsInBulk)
  @Post('bulk')
  @HttpCode(200)
  async runBulk(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(supplyBulkSchema)) input: SupplyBulk,
  ): Promise<ApiData<SupplyBulkResultDto>> {
    return { data: await this.bulk.run(principal, input) };
  }

  // Creates terms and records what they cost. A dry run stores nothing.
  @RequireSecondFactor((body) => (body as { dryRun?: unknown } | undefined)?.dryRun !== true)
  @Post('import')
  @HttpCode(200)
  async import(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(supplyImportSchema)) input: SupplyImport,
  ): Promise<ApiData<SupplyImportResultDto>> {
    return { data: await this.files.run(principal, input) };
  }

  @Get('export')
  async export(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(supplyAccountQuerySchema)) query: SupplyAccountQuery,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    void sendFile(reply, {
      body: await this.files.export(principal, query),
      fileName: 'supply-accounts.csv',
      contentType: 'text/csv; charset=utf-8',
    });
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.get(id) };
  }

  /** Why it serves nothing now, and what to do about it. */
  @Get(':id/service')
  async service(@Param('id') id: string): Promise<ApiData<SupplyAccountServiceDto>> {
    return { data: await this.serviceStatus.of(id) };
  }

  // Hands the account to one workspace, or opens it to the others.
  @RequireSecondFactor((body) => 'dedicatedWorkspaceId' in Object(body))
  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateSupplyAccountSchema)) input: UpdateSupplyAccount,
  ): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.update(principal, id, input) };
  }

  // Switching off has to work at once.
  @RequireSecondFactor((body) => (body as { enabled?: unknown } | undefined)?.enabled !== false)
  @Post(':id/routing')
  @HttpCode(200)
  async setRouting(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(setAccountRoutingSchema)) input: SetAccountRouting,
  ): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.setRouting(principal, id, input.enabled) };
  }

  // With routing enabled this puts the capacity back into use. Stopping has to work at once.
  @RequireSecondFactor((body) => activates(body) || attests(body))
  @Post(':id/transition')
  @HttpCode(200)
  async transition(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(transitionAccountSchema)) input: TransitionAccount,
  ): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.transition(principal, id, input) };
  }

  @Post(':id/verify')
  @HttpCode(200)
  async verify(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<SupplyVerificationDto>> {
    return { data: await this.accounts.verify(principal, id) };
  }

  @Post(':id/refresh-quota')
  @HttpCode(200)
  async refreshQuota(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<SupplyQuotaRefreshDto>> {
    return { data: await this.accounts.refreshQuota(principal, id) };
  }

  @Post(':id/archive')
  @HttpCode(200)
  async archive(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(supplyReasonSchema)) input: SupplyReason,
  ): Promise<ApiData<SupplyAccountDto>> {
    return { data: await this.accounts.archive(principal, id, input.reason) };
  }

  @Get(':id/events')
  events(
    @Param('id') id: string,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<SupplyAccountEventDto>> {
    return this.accounts.events(id, query);
  }

  @Get(':id/terms')
  async listTerms(@Param('id') id: string): Promise<ApiData<SupplyTermDto[]>> {
    return { data: await this.terms.list(id) };
  }

  // A term and a renewal record a purchase expense.
  @RequireSecondFactor()
  @Post(':id/terms')
  async createTerm(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(createSupplyTermSchema)) input: CreateSupplyTerm,
  ): Promise<ApiData<SupplyTermDto>> {
    return { data: await this.terms.create(principal, id, input) };
  }

  @RequireSecondFactor()
  @Post(':id/renewals')
  async renew(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(createSupplyRenewalSchema)) input: CreateSupplyRenewal,
  ): Promise<ApiData<SupplyTermDto>> {
    return { data: await this.terms.renew(principal, id, input) };
  }

  @Get(':id/credential')
  async credential(@Param('id') id: string): Promise<ApiData<SupplyCredentialDto | null>> {
    return { data: await this.credentials.read(id) };
  }

  @RequireSecondFactor()
  @Put(':id/credential')
  async setCredential(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(setSupplyCredentialSchema)) input: SetSupplyCredential,
  ): Promise<ApiData<SupplyCredentialDto>> {
    return { data: await this.credentials.set(principal, id, input) };
  }

  @RequireSecondFactor()
  @Post(':id/credential/link')
  @HttpCode(200)
  async linkCredential(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(linkSupplyCredentialSchema)) input: LinkSupplyCredential,
  ): Promise<ApiData<SupplyCredentialDto>> {
    return { data: await this.credentials.link(principal, id, input) };
  }

  @Delete(':id/credential')
  async removeCredential(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<SupplyAccountDto>> {
    await this.credentials.remove(principal, id);
    return { data: await this.accounts.get(id) };
  }
}

/** Capacity pools. The routing policy of a pool belongs to the routing area. */
@RequireOperator()
@Controller('api/admin/supply/pools')
export class SupplyPoolsController {
  constructor(private readonly pools: PoolsService) {}

  @Get()
  list(
    @Query(new ZodPipe(supplyPoolQuerySchema)) query: SupplyPoolQuery,
  ): Promise<ApiPage<SupplyPoolDto>> {
    return this.pools.list(query);
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyPoolSchema)) input: CreateSupplyPool,
  ): Promise<ApiData<SupplyPoolDto>> {
    return { data: await this.pools.create(principal, input) };
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<ApiData<SupplyPoolDto>> {
    return { data: await this.pools.get(id) };
  }

  // Pausing has to work at once.
  @RequireSecondFactor(opensPool)
  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateSupplyPoolSchema)) input: UpdateSupplyPool,
  ): Promise<ApiData<SupplyPoolDto>> {
    return { data: await this.pools.update(principal, id, input) };
  }

  @Get(':id/members')
  async members(@Param('id') id: string): Promise<ApiData<SupplyPoolMemberDto[]>> {
    return { data: await this.pools.members(id) };
  }

  // Without `enabled` the member is enabled. Taking it out of use has to work at once.
  @RequireSecondFactor((body) => (body as { enabled?: unknown } | undefined)?.enabled !== false)
  @Put(':id/members/:accountId')
  async setMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
    @Body(new OperatorTextPipe(setPoolMemberSchema)) input: SetPoolMember,
  ): Promise<ApiData<SupplyPoolMemberDto>> {
    return { data: await this.pools.setMember(principal, id, accountId, input) };
  }

  @Delete(':id/members/:accountId')
  async removeMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
  ): Promise<ApiData<{ ok: true }>> {
    await this.pools.removeMember(principal, id, accountId);
    return { data: { ok: true } };
  }
}

/** Shared contractual limits. */
@RequireOperator()
@Controller('api/admin/supply/quota-groups')
export class SupplyQuotaGroupsController {
  constructor(private readonly pools: PoolsService) {}

  @Get()
  async list(
    @Query(new ZodPipe(quotaGroupQuerySchema)) query: QuotaGroupQuery,
  ): Promise<ApiData<SupplyQuotaGroupDto[]>> {
    return { data: await this.pools.quotaGroups(query.agreementId) };
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createQuotaGroupSchema)) input: CreateQuotaGroup,
  ): Promise<ApiData<SupplyQuotaGroupDto>> {
    return { data: await this.pools.createQuotaGroup(principal, input) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateQuotaGroupSchema)) input: UpdateQuotaGroup,
  ): Promise<ApiData<SupplyQuotaGroupDto>> {
    return { data: await this.pools.updateQuotaGroup(principal, id, input) };
  }
}

/** What supply rules need to know about a customer workspace. */
@RequireOperator()
@Controller('api/admin/supply/workspace-profiles')
export class SupplyWorkspaceProfilesController {
  constructor(private readonly pools: PoolsService) {}

  @Get()
  list(
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<SupplyWorkspaceProfileDto>> {
    return this.pools.listProfiles(query);
  }

  @Get(':workspaceId')
  async get(
    @Param('workspaceId') workspaceId: string,
  ): Promise<ApiData<SupplyWorkspaceProfileDto>> {
    return { data: await this.pools.getProfile(workspaceId) };
  }

  // The profile decides which agreements cover the workspace.
  @RequireSecondFactor()
  @Put(':workspaceId')
  async set(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body(new OperatorTextPipe(setWorkspaceProfileSchema)) input: SetWorkspaceProfile,
  ): Promise<ApiData<SupplyWorkspaceProfileDto>> {
    return { data: await this.pools.setProfile(principal, workspaceId, input) };
  }
}

/** Upcoming and recorded renewals. Nothing here buys or renews at a supplier. */
@RequireOperator()
@Controller('api/admin/supply/renewals')
export class SupplyRenewalsController {
  constructor(
    private readonly renewals: RenewalsService,
    private readonly expiry: ExpiryService,
  ) {}

  @Get('upcoming')
  upcoming(
    @Query(new ZodPipe(supplyRenewalQuerySchema)) query: SupplyRenewalQuery,
  ): Promise<ApiPage<SupplyRenewalDto>> {
    return this.renewals.upcoming(query);
  }

  @Get('summary')
  async summary(
    @Query(new ZodPipe(supplyRenewalQuerySchema)) query: SupplyRenewalQuery,
  ): Promise<ApiData<SupplyRenewalSummaryDto>> {
    return { data: await this.renewals.summary(query) };
  }

  @Get('history')
  history(
    @Query(new ZodPipe(supplyRenewalHistoryQuerySchema)) query: SupplyRenewalHistoryQuery,
  ): Promise<ApiPage<SupplyTermDto>> {
    return this.renewals.history(query);
  }

  @Get('settings')
  async settings(): Promise<ApiData<SupplyInventorySettingsDto>> {
    return { data: await this.expiry.settings() };
  }

  @Put('settings')
  async setSettings(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(setInventorySettingsSchema)) input: SetInventorySettings,
  ): Promise<ApiData<SupplyInventorySettingsDto>> {
    return { data: await this.expiry.setSettings(principal, input) };
  }
}
