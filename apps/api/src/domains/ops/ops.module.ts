// Ops domain module: health, metrics, operational endpoints. Owner: ATLAS.
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.ts';
import { MetricsModule } from './metrics.module.ts';
import { SystemHealthController } from './system-health.controller.ts';

@Module({
  imports: [MetricsModule],
  controllers: [HealthController, SystemHealthController],
  providers: [],
  exports: [MetricsModule],
})
export class OpsDomainModule {}
