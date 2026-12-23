// Gateway domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(GATEWAY_CLIENT)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';
import { GATEWAY_CLIENT, RATE_LIMIT_PORT } from '@muxai/contracts';
import { notImplementedPort } from '../../common/not-implemented.ts';

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: GATEWAY_CLIENT, useValue: notImplementedPort('GatewayClient') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: RATE_LIMIT_PORT, useValue: notImplementedPort('RateLimitPort') },
  ],
  exports: [GATEWAY_CLIENT, RATE_LIMIT_PORT],
})
export class GatewayDomainModule {}
