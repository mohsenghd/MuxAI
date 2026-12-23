import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.ts';
import { PrismaService } from '../src/common/prisma.service.ts';

describe('scaffold (gate G1)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves liveness', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('reaches PostgreSQL and Redis', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.json()).toMatchObject({ status: 'ok', checks: { database: { ok: true }, redis: { ok: true } } });
  });

  it('uses the shared contracts at runtime', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(res.json().data).toMatchObject({ mode: 'demo', zero: '0.000000000' });
  });

  it('round-trips bigint money through Prisma on real PostgreSQL', async () => {
    const prisma = app.get(PrismaService).client;
    const workspace = await prisma.workspace.create({ data: { name: 'g1' } });
    const row = await prisma.apiKey.create({
      data: {
        workspaceId: workspace.id,
        keyId: `g1-${workspace.id}`,
        verifier: 'unusable',
        name: 'g1',
        displayPrefix: 'g1',
        spendingLimitNano: 10_000_000_000n,
      },
    });
    const read = await prisma.apiKey.findUniqueOrThrow({ where: { id: row.id } });
    expect(read.spendingLimitNano).toBe(10_000_000_000n);
    await prisma.workspace.delete({ where: { id: workspace.id } });
  });
});

describe('auth seam (gate G1)', () => {
  it('rejects unauthenticated access to a default-protected route with the error envelope', async () => {
    const { Controller, Get, Module } = await import('@nestjs/common');
    @Controller('api/_probe')
    class ProbeController {
      @Get()
      get() {
        return { data: 'secret' };
      }
    }
    @Module({ imports: [AppModule], controllers: [ProbeController] })
    class ProbeModule {}
    const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    const probeApp = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await probeApp.init();
    await probeApp.getHttpAdapter().getInstance().ready();
    const res = await probeApp.inject({ method: 'GET', url: '/api/_probe' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    await probeApp.close();
  });
});
