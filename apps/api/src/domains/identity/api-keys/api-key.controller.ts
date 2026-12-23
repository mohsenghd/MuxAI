import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  createApiKeyRequestSchema,
  type ApiData,
  type ApiKeyDto,
  type CreateApiKeyRequest,
  type CreatedApiKeyDto,
  type Principal,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../../common/auth/decorators.ts';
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

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createApiKeyRequestSchema)) body: CreateApiKeyRequest,
  ): Promise<ApiData<CreatedApiKeyDto>> {
    return { data: await this.apiKeys.create(principal.workspaceId, asSession(principal), body) };
  }

  @Post(':id/revoke')
  @HttpCode(200)
  async revoke(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<ApiKeyDto>> {
    return { data: await this.apiKeys.revoke(principal.workspaceId, asSession(principal), id) };
  }
}
