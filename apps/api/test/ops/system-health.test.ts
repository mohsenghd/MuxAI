import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { loadEnv } from '@muxai/config';
import { JOB_REGISTRY, systemHealthSchema, type Principal } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrincipalGuard } from '../../src/common/auth/principal.guard.ts';
import { PrincipalResolver } from '../../src/common/auth/principal-resolver.ts';
import { AppExceptionFilter } from '../../src/common/http/app-exception.filter.ts';
import { jobRegistryProvider } from '../../src/common/jobs/index.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ENV, PROCESS_ROLE, REDIS } from '../../src/common/tokens.ts';
import { MetricsCollector } from '../../src/domains/ops/metrics.collector.ts';
import { OpsDomainModule } from '../../src/domains/ops/ops.module.ts';

// Stands in for the identity domain: the guard only needs the resolved principal.
const resolver = {
  async resolveSession(request: { headers: Record<string, unknown> }): Promise<Principal | null> {
    const who = request.headers['x-test-user'];
    if (!who) return null;
    return { kind: 'session', role: 'ADMIN', isPlatformOperator: who === 'operator' } as unknown as Principal;
  },
  async resolveApiKey() {
    return null;
  },
};

const env = loadEnv();

@Global()
@Module({
  providers: [
    { provide: ENV, useValue: env },
    { provide: PROCESS_ROLE, useValue: 'api' },
    { provide: REDIS, useFactory: () => new Redis(env.REDIS_URL, { keyPrefix: env.REDIS_KEY_PREFIX }) },
    PrismaService,
    jobRegistryProvider,
    { provide: PrincipalResolver, useValue: resolver },
    { provide: APP_GUARD, useClass: PrincipalGuard },
    { provide: APP_FILTER, useClass: AppExceptionFilter },
  ],
  exports: [ENV, REDIS, PrismaService, JOB_REGISTRY],
})
class InfraTestModule {}

describe('ops endpoints', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [InfraTestModule, OpsDomainModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    const redis = app.get<Redis>(REDIS);
    await app.close();
    redis.disconnect();
  });

  const get = (url: string, user?: string) =>
    app.inject({ method: 'GET', url, headers: user ? { 'x-test-user': user } : {} });

  it('keeps liveness, readiness and meta public', async () => {
    expect((await get('/health/live')).json()).toEqual({ status: 'ok' });
    expect((await get('/health/ready')).json()).toMatchObject({ status: 'ok' });
    expect((await get('/api/meta')).statusCode).toBe(200);
  });

  it('denies system health to anonymous users and to workspace admins', async () => {
    expect((await get('/api/admin/system/health')).statusCode).toBe(401);
    const admin = await get('/api/admin/system/health', 'admin');
    expect(admin.statusCode).toBe(403);
    expect(admin.body).not.toContain('uptimeSeconds');
  });

  it('serves a schema-valid report without secrets to an operator', async () => {
    app.get(MetricsCollector).record('provider.demo', 12.5, 'server_error');
    const res = await get('/api/admin/system/health', 'operator');
    expect(res.statusCode).toBe(200);
    const data = systemHealthSchema.parse(res.json().data);
    expect(data).toMatchObject({ status: 'ok', database: { ok: true }, redis: { ok: true } });
    expect(Array.isArray(data.jobs.queues)).toBe(true);
    expect(data.operations).toContainEqual(expect.objectContaining({ name: 'provider.demo', serverErrors: 1 }));
    const live = data.routes.find((r) => r.name === 'GET /health/live');
    expect(live).toMatchObject({ count: 1, serverErrors: 0 });
    // Guard rejections are counted.
    expect(data.routes.find((r) => r.name === 'GET /api/admin/system/health')?.clientErrors).toBe(2);
    for (const secret of [env.DATABASE_URL, env.API_KEY_PEPPER, env.CREDENTIALS_ENCRYPTION_KEY]) {
      expect(res.body).not.toContain(secret);
    }
  });
});
