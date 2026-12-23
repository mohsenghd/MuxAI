// Ops domain module: health, metrics, operational endpoints. Owner: ATLAS.
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.ts';

@Module({
  imports: [],
  controllers: [HealthController],
  providers: [],
  exports: [],
})
export class OpsDomainModule {}
