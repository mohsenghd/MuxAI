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
    const row = await prisma.scaffoldProbe.create({ data: { note: 'g1', amount: 10_000_000_000n } });
    const read = await prisma.scaffoldProbe.findUniqueOrThrow({ where: { id: row.id } });
    expect(read.amount).toBe(10_000_000_000n);
    await prisma.scaffoldProbe.delete({ where: { id: row.id } });
  });
});
