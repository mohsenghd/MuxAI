// Gateway domain module. The module is global: other domains inject this domain's ports by token
// (`@Inject(GATEWAY_CLIENT)`) and never import its services or tables. Owner: NOVA.
import { Global, Module, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@muxai/config';
import {
  GATEWAY_CLIENT,
  GATEWAY_DISPATCH,
  PROVIDER_CREDENTIAL_PORT,
  RATE_LIMIT_PORT,
  ROUTE_COST_PORT,
} from '@muxai/contracts';
import { ENV } from '../../common/tokens.ts';
import { ADAPTERS, createAdapterRegistry } from './adapters.provider.ts';
import { AuditedChanges } from './admin/audited-changes.service.ts';
import { CatalogAdminController, ProvidersController } from './admin/admin.controller.ts';
import { CatalogAdminService } from './admin/catalog-admin.service.ts';
import { MonitoringService } from './admin/monitoring.service.ts';
import { ProviderBalanceService } from './admin/provider-balance.service.ts';
import { ProviderHealthService } from './admin/provider-health.service.ts';
import { ProvidersService } from './admin/providers.service.ts';
import { AnthropicController } from './anthropic.controller.ts';
import { BatchController } from './batch/batch.controller.ts';
import { BatchService } from './batch/batch.service.ts';
import { CatalogService } from './catalog.service.ts';
import { CredentialVault } from './credential-vault.ts';
import { DemoCatalogService } from './demo-catalog.service.ts';
import { registerDialectErrors } from './dialect-errors.ts';
import { GatewayClientService } from './gateway-client.service.ts';
import { GatewayJobsService } from './jobs/gateway-jobs.service.ts';
import { InterruptedRequestsJob } from './jobs/interrupted-requests.job.ts';
import { IdempotencyService } from './idempotency.service.ts';
import { RetentionJob } from './jobs/retention.job.ts';
import { RateLimitRulesService } from './limits/rate-limit-rules.service.ts';
import { RateLimitService } from './limits/rate-limit.service.ts';
import {
  AdminRateLimitsController,
  LimitStatusController,
  WorkspaceRateLimitsController,
} from './limits/rate-limits.controller.ts';
import { ModelsController } from './models.controller.ts';
import { OpenAiController } from './openai.controller.ts';
import { OrchestratorService } from './orchestrator.service.ts';
import { RequestLogService } from './request-log.service.ts';
import { RoutingSettingsService } from './routing-settings.service.ts';
import { SupplyAttemptsService } from './supply/supply-attempts.service.ts';
import { RoutingDecisionsService } from './supply/routing-decisions.service.ts';
import { RoutingPoliciesService } from './supply/routing-policies.service.ts';
import { SupplyEnforcementService } from './supply/supply-enforcement.service.ts';
import { SupplyIncidentsService } from './supply/supply-incidents.service.ts';
import { SupplyPlannerService } from './supply/supply-planner.service.ts';
import { SupplyPorts } from './supply/supply-ports.service.ts';
import { SupplySourcesService } from './supply/supply-sources.service.ts';
import { SyntheticCatalogService } from './synthetic-catalog.service.ts';
import { GeminiController } from './gemini.controller.ts';
import { ConfigVersionService } from './state/config-version.service.ts';
import { GatewayRedis } from './state/gateway-redis.ts';
import { RouteStateService } from './state/route-state.service.ts';
import { CREDENTIAL_VAULT } from './tokens.ts';

@Global()
@Module({
  controllers: [
    OpenAiController,
    AnthropicController,
    GeminiController,
    BatchController,
    ModelsController,
    LimitStatusController,
    WorkspaceRateLimitsController,
    AdminRateLimitsController,
    ProvidersController,
    CatalogAdminController,
  ],
  providers: [
    { provide: ADAPTERS, inject: [ENV], useFactory: (env: Env) => createAdapterRegistry(env) },
    {
      provide: CREDENTIAL_VAULT,
      inject: [ENV],
      useFactory: (env: Env) => CredentialVault.fromEnv(env),
    },
    DemoCatalogService,
    SyntheticCatalogService,
    CatalogService,
    SupplyPorts,
    SupplySourcesService,
    RoutingPoliciesService,
    RoutingDecisionsService,
    SupplyPlannerService,
    SupplyIncidentsService,
    SupplyEnforcementService,
    SupplyAttemptsService,
    IdempotencyService,
    RequestLogService,
    AuditedChanges,
    RoutingSettingsService,
    GatewayRedis,
    ConfigVersionService,
    RouteStateService,
    RateLimitService,
    RateLimitRulesService,
    OrchestratorService,
    GatewayClientService,
    ProviderBalanceService,
    ProviderHealthService,
    ProvidersService,
    CatalogAdminService,
    MonitoringService,
    BatchService,
    GatewayJobsService,
    InterruptedRequestsJob,
    RetentionJob,
    { provide: GATEWAY_CLIENT, useExisting: GatewayClientService },
    { provide: GATEWAY_DISPATCH, useExisting: RequestLogService },
    { provide: ROUTE_COST_PORT, useExisting: CatalogService },
    // For the supply inventory, which stores no key that is an ordinary provider's.
    { provide: PROVIDER_CREDENTIAL_PORT, useExisting: CatalogService },
    { provide: RATE_LIMIT_PORT, useExisting: RateLimitService },
  ],
  exports: [
    GATEWAY_CLIENT,
    GATEWAY_DISPATCH,
    RATE_LIMIT_PORT,
    ROUTE_COST_PORT,
    PROVIDER_CREDENTIAL_PORT,
    // For the supply inventory (contracts: CREDENTIAL_VAULT_PORT).
    CREDENTIAL_VAULT,
    // For supply/routing, the other half of this owner's work.
    ADAPTERS,
    RouteStateService,
    AuditedChanges,
    CatalogService,
    RoutingPoliciesService,
    SupplyPorts,
    SupplySourcesService,
    SupplyPlannerService,
    SupplyIncidentsService,
    SupplyEnforcementService,
  ],
})
export class GatewayDomainModule implements OnModuleInit {
  onModuleInit(): void {
    registerDialectErrors();
  }
}
