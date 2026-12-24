// `/api/admin/supply/profiles` and `/api/admin/supply/connections`. No response carries a credential.
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  createSupplyConnectionSchema,
  setConnectionEnabledSchema,
  setConnectionModelsSchema,
  supplyConnectionQuerySchema,
  updateSupplyConnectionSchema,
} from '@muxai/contracts';
import type {
  ApiData,
  ApiPage,
  CreateSupplyConnection,
  Principal,
  SetConnectionEnabled,
  SetConnectionModels,
  SupplierProfileDto,
  SupplyConnectionDto,
  SupplyConnectionQuery,
  UpdateSupplyConnection,
} from '@muxai/contracts';
import {
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { ConnectionsService } from './connections.service.ts';
import { ProfilesService } from './profiles.service.ts';

/** Anything but a new name decides where a key goes or how the capacity is paid for. */
const reconfigures = (body: unknown): boolean =>
  typeof body !== 'object' || body === null || Object.keys(body).some((key) => key !== 'name');
/** Only a list in which every entry is switched off, or an empty one, stops something. */
const mapsModel = (body: unknown): boolean => {
  const { models } = Object(body) as { models?: unknown };
  return (
    !Array.isArray(models) ||
    models.some((entry) => (Object(entry) as { enabled?: unknown }).enabled !== false)
  );
};

@RequireOperator()
@Controller('api/admin/supply/profiles')
export class SupplierProfilesController {
  constructor(private readonly profiles: ProfilesService) {}

  @Get()
  list(): ApiData<SupplierProfileDto[]> {
    return { data: this.profiles.list() };
  }
}

@RequireOperator()
@Controller('api/admin/supply/connections')
export class SupplyConnectionsController {
  constructor(private readonly connections: ConnectionsService) {}

  @Get()
  list(
    @Query(new ZodPipe(supplyConnectionQuerySchema)) query: SupplyConnectionQuery,
  ): Promise<ApiPage<SupplyConnectionDto>> {
    return this.connections.list(query);
  }

  // Always switched off and without a credential.
  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyConnectionSchema)) input: CreateSupplyConnection,
  ): Promise<ApiData<SupplyConnectionDto>> {
    return { data: await this.connections.create(principal, input) };
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<ApiData<SupplyConnectionDto>> {
    return { data: await this.connections.get(id) };
  }

  @RequireSecondFactor(reconfigures)
  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateSupplyConnectionSchema)) input: UpdateSupplyConnection,
  ): Promise<ApiData<SupplyConnectionDto>> {
    return { data: await this.connections.update(principal, id, input) };
  }

  @RequireSecondFactor(mapsModel)
  @Put(':id/models')
  async setModels(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(setConnectionModelsSchema)) input: SetConnectionModels,
  ): Promise<ApiData<SupplyConnectionDto>> {
    return { data: await this.connections.setModels(principal, id, input) };
  }

  // Switching off has to work at once.
  @RequireSecondFactor((body) => (body as { enabled?: unknown } | undefined)?.enabled !== false)
  @Post(':id/enabled')
  @HttpCode(200)
  async setEnabled(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(setConnectionEnabledSchema)) input: SetConnectionEnabled,
  ): Promise<ApiData<SupplyConnectionDto>> {
    return { data: await this.connections.setEnabled(principal, id, input.enabled) };
  }
}
