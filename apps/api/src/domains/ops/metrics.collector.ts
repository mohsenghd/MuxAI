// In-process latency and error counters. Per process and reset on restart by design.
// Other domains may inject MetricsCollector and call `record` (e.g. per provider route).
// Names must come from a bounded set: never put IDs, keys or user input in them.
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance } from 'fastify';
import type { LatencyCounter } from '@muxai/contracts';

export type Outcome = 'ok' | 'client_error' | 'server_error';

const SAMPLES = 200;
const MAX_NAMES = 500;

interface Series {
  count: number;
  clientErrors: number;
  serverErrors: number;
  totalMs: number;
  maxMs: number;
  recent: number[];
}

const round = (ms: number) => Math.round(ms * 100) / 100;

@Injectable()
export class MetricsCollector implements OnModuleInit {
  private readonly routes = new Map<string, Series>();
  private readonly operations = new Map<string, Series>();

  constructor(private readonly adapterHost: HttpAdapterHost) {}

  /** HTTP requests are observed with a Fastify hook so guard rejections are counted too. */
  onModuleInit(): void {
    // Absent in the worker's application context.
    const fastify = this.adapterHost?.httpAdapter?.getInstance<FastifyInstance>();
    fastify?.addHook('onResponse', async (request, reply) => {
      const route = request.routeOptions.url;
      const name = route ? `${request.method} ${route}` : 'unmatched';
      const status = reply.statusCode;
      this.add(this.routes, name, reply.elapsedTime, status >= 500 ? 'server_error' : status >= 400 ? 'client_error' : 'ok');
    });
  }

  record(name: string, durationMs: number, outcome: Outcome = 'ok'): void {
    this.add(this.operations, name, durationMs, outcome);
  }

  routeCounters(): LatencyCounter[] {
    return this.summarize(this.routes);
  }

  operationCounters(): LatencyCounter[] {
    return this.summarize(this.operations);
  }

  private add(map: Map<string, Series>, name: string, ms: number, outcome: Outcome): void {
    let series = map.get(name);
    if (!series) {
      if (map.size >= MAX_NAMES) return;
      series = { count: 0, clientErrors: 0, serverErrors: 0, totalMs: 0, maxMs: 0, recent: [] };
      map.set(name, series);
    }
    series.recent[series.count % SAMPLES] = ms;
    series.count += 1;
    series.totalMs += ms;
    series.maxMs = Math.max(series.maxMs, ms);
    if (outcome === 'client_error') series.clientErrors += 1;
    if (outcome === 'server_error') series.serverErrors += 1;
  }

  private summarize(map: Map<string, Series>): LatencyCounter[] {
    return [...map.entries()]
      .map(([name, s]) => {
        const sorted = [...s.recent].sort((a, b) => a - b);
        return {
          name,
          count: s.count,
          clientErrors: s.clientErrors,
          serverErrors: s.serverErrors,
          avgMs: round(s.totalMs / s.count),
          p95Ms: round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0),
          maxMs: round(s.maxMs),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
