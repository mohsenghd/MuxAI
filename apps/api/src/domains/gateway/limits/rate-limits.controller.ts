import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  adminCreateRateLimitRuleSchema,
  adminRateLimitsQuerySchema,
  createRateLimitRuleSchema,
  updateRateLimitRuleSchema,
} from '@muxai/contracts';
import type {
  AdminCreateRateLimitRule,
  ApiData,
  CreateRateLimitRule,
  LimitStatusDto,
  Principal,
  RateLimitRuleDto,
  UpdateRateLimitRule,
} from '@muxai/contracts';
import {
  CurrentPrincipal,
  RequireAdmin,
  RequireOperator,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { CatalogService } from '../catalog.service.ts';
import { RateLimitRulesService } from './rate-limit-rules.service.ts';
import { RateLimitService } from './rate-limit.service.ts';

@Controller('api/limits')
export class LimitStatusController {
  constructor(
    private readonly limits: RateLimitService,
    private readonly catalog: CatalogService,
  ) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<ApiData<LimitStatusDto[]>> {
    const models = await this.catalog.listModels(principal);
    return {
      data: await this.limits.status(
        principal,
        models.map((model) => model.id),
      ),
    };
  }
}

@RequireAdmin()
@Controller('api/workspaces/current/rate-limits')
export class WorkspaceRateLimitsController {
  constructor(private readonly rules: RateLimitRulesService) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<ApiData<RateLimitRuleDto[]>> {
    return { data: await this.rules.listForWorkspace(principal.workspaceId) };
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createRateLimitRuleSchema)) input: CreateRateLimitRule,
  ): Promise<ApiData<RateLimitRuleDto>> {
    const { workspaceId } = principal;
    return { data: await this.rules.create(principal, { workspaceId }, workspaceId, input) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateRateLimitRuleSchema)) input: UpdateRateLimitRule,
  ): Promise<ApiData<RateLimitRuleDto>> {
    return {
      data: await this.rules.update(principal, { workspaceId: principal.workspaceId }, id, input),
    };
  }

  @Delete(':id')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<{ ok: true }>> {
    await this.rules.remove(principal, { workspaceId: principal.workspaceId }, id);
    return { data: { ok: true } };
  }
}

@RequireOperator()
@Controller('api/admin/rate-limits')
export class AdminRateLimitsController {
  constructor(private readonly rules: RateLimitRulesService) {}

  @Get()
  async list(
    @Query(new ZodPipe(adminRateLimitsQuerySchema)) query: { workspaceId?: string },
  ): Promise<ApiData<RateLimitRuleDto[]>> {
    return { data: await this.rules.listAll(query.workspaceId) };
  }

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(adminCreateRateLimitRuleSchema)) input: AdminCreateRateLimitRule,
  ): Promise<ApiData<RateLimitRuleDto>> {
    const { workspaceId, ...rule } = input;
    return { data: await this.rules.create(principal, 'operator', workspaceId, rule) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateRateLimitRuleSchema)) input: UpdateRateLimitRule,
  ): Promise<ApiData<RateLimitRuleDto>> {
    return { data: await this.rules.update(principal, 'operator', id, input) };
  }

  @Delete(':id')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<{ ok: true }>> {
    await this.rules.remove(principal, 'operator', id);
    return { data: { ok: true } };
  }
}
