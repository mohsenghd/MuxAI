import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  createApiKeyRequestSchema,
  updateApiKeyRequestSchema,
  type ApiData,
  type ApiKeyDto,
  type CreateApiKeyRequest,
  type CreatedApiKeyDto,
  type Principal,
  type UpdateApiKeyRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin, RequireSecondFactor } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { ApiKeyService } from './api-key.service.ts';

@RequireAdmin()
@Controller('api/workspaces/current/api-keys')
export class ApiKeyController {
  constructor(private readonly apiKeys: ApiKeyService) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<ApiData<ApiKeyDto[]>> {
    return { data: await this.apiKeys.list(principal.workspaceId) };
  }

  @RequireSecondFactor()
  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createApiKeyRequestSchema)) body: CreateApiKeyRequest,
  ): Promise<ApiData<CreatedApiKeyDto>> {
    return { data: await this.apiKeys.create(principal.workspaceId, asSession(principal), body) };
  }

  /**
   * An expiry, a cap, the models or the owner can be widened as well as narrowed, and only the
   * stored key tells which. Whoever has to stop a key at once revokes it.
   */
  @RequireSecondFactor((body) => Object.keys(body ?? {}).some((field) => field !== 'name'))
  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateApiKeyRequestSchema)) body: UpdateApiKeyRequest,
  ): Promise<ApiData<ApiKeyDto>> {
    return { data: await this.apiKeys.update(principal.workspaceId, asSession(principal), id, body) };
  }

  @RequireSecondFactor()
  @Post(':id/rotate')
  @HttpCode(200)
  async rotate(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<CreatedApiKeyDto>> {
    return { data: await this.apiKeys.rotate(principal.workspaceId, asSession(principal), id) };
  }

  @Post(':id/revoke')
  @HttpCode(200)
  async revoke(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<ApiKeyDto>> {
    return { data: await this.apiKeys.revoke(principal.workspaceId, asSession(principal), id) };
  }
}
