import { Global, Module } from '@nestjs/common';
import { MetricsCollector } from './metrics.collector.ts';

/** Global so any domain can inject MetricsCollector without importing the ops domain. */
@Global()
@Module({ providers: [MetricsCollector], exports: [MetricsCollector] })
export class MetricsModule {}
