// `/api/admin/supply/**`, routing part. Operator only: none of this is ever shown to a customer.
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  createRoutingPolicySchema,
  poolSharesQuerySchema,
  previewDistributionSchema,
  previewRoutingPolicySchema,
  resolveSupplyIncidentSchema,
  routingDecisionQuerySchema,
  routingDistributionQuerySchema,
  routingDrainQuerySchema,
  routingPolicyQuerySchema,
  simulateRoutingSchema,
  supplyIncidentQuerySchema,
  supplySourceHealthQuerySchema,
  updateRoutingPolicySchema,
} from '@muxai/contracts';
import type {
  AccountDrainDto,
  ApiData,
  ApiPage,
  CreateRoutingPolicy,
  DistributionPreviewDto,
  PoolSharesDto,
  PoolSharesQuery,
  PreviewDistribution,
  PreviewRoutingPolicy,
  Principal,
  ResolveSupplyIncident,
  RoutingDecisionDto,
  RoutingDecisionQuery,
  RoutingDistributionDto,
  RoutingDistributionQuery,
  RoutingDrainQuery,
  RoutingPlanDto,
  RoutingPolicyDto,
  RoutingPolicyQuery,
  RoutingPreviewDto,
  SimulateRouting,
  SupplyIncidentDto,
  SupplyIncidentQuery,
  SupplySourceHealthDto,
  SupplySourceHealthQuery,
  UpdateRoutingPolicy,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { DecisionsService } from './decisions.service.ts';
import { DistributionPreviewService } from './distribution-preview.service.ts';
import { IncidentsService } from './incidents.service.ts';
import { PoliciesService } from './policies.service.ts';
import { PoolOperationsService } from './pool-operations.service.ts';
import { SimulatorService } from './simulator.service.ts';
import { SourceHealthService } from './source-health.service.ts';

@RequireOperator()
@Controller('api/admin/supply')
export class SupplyRoutingController {
  constructor(
    private readonly policies: PoliciesService,
    private readonly simulator: SimulatorService,
    private readonly distributions: DistributionPreviewService,
    private readonly pools: PoolOperationsService,
    private readonly decisions: DecisionsService,
    private readonly incidents: IncidentsService,
    private readonly health: SourceHealthService,
  ) {}

  @Get('routing/policies')
  listPolicies(
    @Query(new ZodPipe(routingPolicyQuerySchema)) query: RoutingPolicyQuery,
  ): Promise<ApiPage<RoutingPolicyDto>> {
    return this.policies.list(query);
  }

  @Post('routing/policies')
  async createPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createRoutingPolicySchema)) input: CreateRoutingPolicy,
  ): Promise<ApiData<RoutingPolicyDto>> {
    return { data: await this.policies.create(asSession(principal), input) };
  }

  @Get('routing/policies/:id')
  async policy(@Param('id') id: string): Promise<ApiData<RoutingPolicyDto>> {
    return { data: await this.policies.get(id) };
  }

  @Patch('routing/policies/:id')
  async updatePolicy(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateRoutingPolicySchema)) input: UpdateRoutingPolicy,
  ): Promise<ApiData<RoutingPolicyDto>> {
    return { data: await this.policies.update(asSession(principal), id, input) };
  }

  @Post('routing/policies/:id/preview')
  @HttpCode(200)
  async preview(
    @Param('id') id: string,
    @Body(new OperatorTextPipe(previewRoutingPolicySchema)) input: PreviewRoutingPolicy,
  ): Promise<ApiData<RoutingPreviewDto>> {
    return { data: await this.simulator.preview(id, input) };
  }

  /** Replaces the live policy with its margin floor and its capacity reserve. */
  @Post('routing/policies/:id/activate')
  @RequireSecondFactor()
  @HttpCode(200)
  async activate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<RoutingPolicyDto>> {
    return { data: await this.policies.activate(asSession(principal), id) };
  }

  @Post('routing/policies/:id/discard')
  @HttpCode(200)
  async discard(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<RoutingPolicyDto>> {
    return { data: await this.policies.discard(asSession(principal), id) };
  }

  @Post('routing/simulate')
  @HttpCode(200)
  async simulate(
    @Body(new OperatorTextPipe(simulateRoutingSchema)) input: SimulateRouting,
  ): Promise<ApiData<RoutingPlanDto>> {
    return { data: await this.simulator.simulate(input) };
  }

  /** A POST for its body only: it changes nothing. */
  @Post('routing/preview-distribution')
  @HttpCode(200)
  async previewDistribution(
    @Body(new OperatorTextPipe(previewDistributionSchema)) input: PreviewDistribution,
  ): Promise<ApiData<DistributionPreviewDto>> {
    return { data: await this.distributions.preview(input) };
  }

  @Get('routing/pools/:poolId/shares')
  async shares(
    @Param('poolId') poolId: string,
    @Query(new ZodPipe(poolSharesQuerySchema)) query: PoolSharesQuery,
  ): Promise<ApiData<PoolSharesDto>> {
    return { data: await this.pools.shares(poolId, query) };
  }

  @Get('routing/drain')
  async drain(
    @Query(new ZodPipe(routingDrainQuerySchema)) query: RoutingDrainQuery,
  ): Promise<ApiData<AccountDrainDto[]>> {
    return { data: await this.pools.drain(query) };
  }

  @Get('routing/decisions')
  listDecisions(
    @Query(new ZodPipe(routingDecisionQuerySchema)) query: RoutingDecisionQuery,
  ): Promise<ApiPage<RoutingDecisionDto>> {
    return this.decisions.list(query);
  }

  @Get('routing/decisions/:requestId')
  async decision(@Param('requestId') requestId: string): Promise<ApiData<RoutingDecisionDto>> {
    return { data: await this.decisions.get(requestId) };
  }

  @Get('routing/distribution')
  async distribution(
    @Query(new ZodPipe(routingDistributionQuerySchema)) query: RoutingDistributionQuery,
  ): Promise<ApiData<RoutingDistributionDto>> {
    return { data: await this.decisions.distribution(query) };
  }

  @Get('incidents')
  listIncidents(
    @Query(new ZodPipe(supplyIncidentQuerySchema)) query: SupplyIncidentQuery,
  ): Promise<ApiPage<SupplyIncidentDto>> {
    return this.incidents.list(query);
  }

  @Get('incidents/:id')
  async incident(@Param('id') id: string): Promise<ApiData<SupplyIncidentDto>> {
    return { data: await this.incidents.get(id) };
  }

  @Post('incidents/:id/acknowledge')
  @HttpCode(200)
  async acknowledge(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<SupplyIncidentDto>> {
    return { data: await this.incidents.acknowledge(asSession(principal), id) };
  }

  /** Can put an account back into use for a model that its supplier refused. */
  @Post('incidents/:id/resolve')
  @RequireSecondFactor()
  @HttpCode(200)
  async resolve(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(resolveSupplyIncidentSchema)) { resolution }: ResolveSupplyIncident,
  ): Promise<ApiData<SupplyIncidentDto>> {
    return { data: await this.incidents.resolve(asSession(principal), id, resolution) };
  }

  @Get('health')
  async sources(
    @Query(new ZodPipe(supplySourceHealthQuerySchema)) query: SupplySourceHealthQuery,
  ): Promise<ApiData<SupplySourceHealthDto[]>> {
    return { data: await this.health.list(query) };
  }
}
