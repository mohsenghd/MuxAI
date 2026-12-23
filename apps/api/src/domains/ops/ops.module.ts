// Ops domain module: health, metrics, operational endpoints. Owner: ATLAS.
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.ts';
import { MetricsModule } from './metrics.module.ts';
import { SupplyMetricsService } from './supply-metrics.service.ts';
import { SystemHealthController } from './system-health.controller.ts';

@Module({
  imports: [MetricsModule],
  controllers: [HealthController, SystemHealthController],
  providers: [SupplyMetricsService],
  exports: [MetricsModule],
})
export class OpsDomainModule {}
