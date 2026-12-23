// Gateway domain module. The module is global: other domains inject this domain's ports by token
// (`@Inject(GATEWAY_CLIENT)`) and never import its services or tables. Owner: NOVA.
import { Global, Module } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { GATEWAY_CLIENT, RATE_LIMIT_PORT } from '@muxai/contracts';
import { ENV } from '../../common/tokens.ts';
import { ADAPTERS, createAdapterRegistry } from './adapters.provider.ts';
import { CatalogService } from './catalog.service.ts';
import { DemoCatalogService } from './demo-catalog.service.ts';
import { GatewayClientService } from './gateway-client.service.ts';
import { ModelsController } from './models.controller.ts';
import { OpenAiController } from './openai.controller.ts';
import { OrchestratorService } from './orchestrator.service.ts';
import { RateLimitService } from './rate-limit.service.ts';
import { RequestLogService } from './request-log.service.ts';

@Global()
@Module({
  imports: [],
  controllers: [OpenAiController, ModelsController],
  providers: [
    { provide: ADAPTERS, inject: [ENV], useFactory: (env: Env) => createAdapterRegistry(env) },
    DemoCatalogService,
    CatalogService,
    RequestLogService,
    OrchestratorService,
    GatewayClientService,
    { provide: GATEWAY_CLIENT, useExisting: GatewayClientService },
    { provide: RATE_LIMIT_PORT, useClass: RateLimitService },
  ],
  exports: [GATEWAY_CLIENT, RATE_LIMIT_PORT],
})
export class GatewayDomainModule {}
