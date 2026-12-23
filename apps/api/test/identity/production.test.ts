// Behaviour with a production configuration, in process.
import { randomBytes } from 'node:crypto';
import { Controller, Get, HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCache, type Env } from '@muxai/config';
import { SESSION_COOKIE } from '@muxai/contracts';
import { Public } from '../../src/common/auth/decorators.ts';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { assertProductionConfig, productionProblems } from '../../src/common/security/production-config.ts';
import { createUser, createWorkspaceWith, postLogin, startTestApp, type TestApp } from './helpers.ts';

const good = (): Env => ({
  ...loadEnv(),
  NODE_ENV: 'production',
  MUXAI_MODE: 'live',
  WEB_ORIGIN: 'https://app.muxai.invalid',
  API_PUBLIC_URL: 'https://api.muxai.invalid',
  API_KEY_PEPPER: randomBytes(32).toString('hex'),
  CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
});

@Public()
@Controller()
class FaultController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(['api/_fault/error', 'v1/_fault/error'])
  error(): never {
    throw new Error('internal detail at D:\\srv\\app.ts');
  }
  @Get(['api/_fault/prisma', 'v1/_fault/prisma'])
  async prismaKnown(): Promise<void> {
    await this.prisma.client.user.update({ where: { id: 'internal-id' }, data: { name: 'x' } });
  }
  @Get(['api/_fault/sql', 'v1/_fault/sql'])
  async sql(): Promise<void> {
    await this.prisma.client.$queryRawUnsafe('SELECT internal_column FROM users');
  }
  @Get(['api/_fault/http', 'v1/_fault/http'])
  http(): never {
    throw new HttpException('internal detail', 500, { cause: new Error('internal cause') });
  }
}

describe('production mode', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp({ controllers: [FaultController], env: good() });
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('sets the session cookie Secure, HttpOnly and SameSite=Lax', async () => {
    const actor = await createUser(t);
    await createWorkspaceWith(t, actor);
    const res = await postLogin(t, actor.email, actor.password);
    expect(res.statusCode).toBe(200);
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE)).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
    });
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d{7,}/);
  });

  it('allows CORS for the web origin only', async () => {
    const preflight = (origin: string) =>
      t.app.inject({
        method: 'OPTIONS',
        url: '/api/me',
        headers: { origin, 'access-control-request-method': 'PATCH' },
      });
    const own = await preflight(t.env.WEB_ORIGIN);
    expect(own.headers['access-control-allow-origin']).toBe(t.env.WEB_ORIGIN);
    expect(own.headers['access-control-allow-credentials']).toBe('true');
    for (const origin of [
      'https://evil.invalid',
      'http://app.muxai.invalid',
      'https://app.muxai.invalid.evil.invalid',
      'https://x.app.muxai.invalid',
      'http://localhost:3000',
      'null',
    ]) {
      expect((await preflight(origin)).headers, origin).not.toHaveProperty('access-control-allow-origin');
      const res = await t.app.inject({ url: '/api/meta', headers: { origin } });
      expect(res.headers, origin).not.toHaveProperty('access-control-allow-origin');
    }
  });

  it('has no demo-only route in live mode', async () => {
    const actor = await createUser(t, { isPlatformOperator: true });
    const res = await postLogin(t, actor.email, actor.password);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
    const demoRoutes = t.routes.filter((r) => /^GET .*\b(dev|demo|mailbox)\b/.test(r)).map((r) => r.slice(4));
    expect(demoRoutes).toEqual(['/api/dev/mailbox']);
    for (const url of demoRoutes) {
      expect((await t.app.inject({ url, cookies: { [SESSION_COOKIE]: cookie } })).statusCode, url).toBe(404);
    }
    expect((await t.app.inject({ url: '/api/meta' })).json().data.mode).toBe('live');
  });

  it('never shows stack traces, Prisma messages or causes in an error body', async () => {
    for (const base of ['/api', '/v1']) {
      for (const fault of ['error', 'prisma', 'sql', 'http']) {
        const res = await t.app.inject({ url: `${base}/_fault/${fault}` });
        expect(res.statusCode, `${base} ${fault}`).toBeGreaterThanOrEqual(500);
        expect(res.body, `${base} ${fault}`).not.toMatch(/internal[- _](detail|id|column|cause)|prisma|\.ts\b|\bat \w|select|node_modules/i);
        expect(res.json(), `${base} ${fault}`).toHaveProperty('error');
      }
    }
    // The server log keeps the cause for the operator.
    expect(t.logs()).toContain('internal detail');
  });
});

describe('production boot check', () => {
  it('accepts random secrets and never complains about good ones', () => {
    for (let i = 0; i < 2000; i += 1) expect(productionProblems({ ...good() })).toEqual([]);
  });

  it.each<[string, Partial<Env>, RegExp]>([
    ['repeated pepper', { API_KEY_PEPPER: '0123456789abcdef'.repeat(4) }, /API_KEY_PEPPER/],
    ['constant pepper', { API_KEY_PEPPER: '0'.repeat(64) }, /API_KEY_PEPPER/],
    ['placeholder pepper', { API_KEY_PEPPER: 'please-change-me-before-going-live-1234' }, /API_KEY_PEPPER/],
    ['constant key', { CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') }, /CREDENTIALS_ENCRYPTION_KEY/],
    ['typed key', { CREDENTIALS_ENCRYPTION_KEY: Buffer.from('correct horse battery staple 123').toString('base64') }, /CREDENTIALS_ENCRYPTION_KEY/],
    ['short key', { CREDENTIALS_ENCRYPTION_KEY: randomBytes(31).toString('base64') }, /CREDENTIALS_ENCRYPTION_KEY/],
    ['database placeholder', { DATABASE_URL: 'postgresql://muxai:CHANGE_ME@db/muxai' }, /DATABASE_URL/],
    ['database without password', { DATABASE_URL: 'postgresql://muxai@db/muxai' }, /DATABASE_URL/],
    ['http web origin', { WEB_ORIGIN: 'http://app.muxai.invalid' }, /WEB_ORIGIN/],
    ['http that only looks local', { WEB_ORIGIN: 'http://localhost.evil.invalid' }, /WEB_ORIGIN/],
    ['http API', { API_PUBLIC_URL: 'http://api.muxai.invalid' }, /API_PUBLIC_URL/],
  ])('refuses: %s, in production only and without printing the value', (_label, bad, message) => {
    const env = { ...good(), ...bad };
    expect(() => assertProductionConfig(env)).toThrow(message);
    expect(productionProblems(env)).toHaveLength(1);
    for (const value of Object.values(bad)) expect(productionProblems(env).join()).not.toContain(value);
    expect(assertProductionConfig({ ...env, NODE_ENV: 'development' })).toMatchObject(bad);
  });

  it('allows plain http on this machine, for the local compose stack', () => {
    const local = { WEB_ORIGIN: 'http://localhost:3000', API_PUBLIC_URL: 'http://127.0.0.1:4000' };
    expect(productionProblems({ ...good(), ...local })).toEqual([]);
  });

  it('is wired into the application: the module graph does not start', async () => {
    const { AppModule } = await import('../../src/app.module.ts');
    const saved = { NODE_ENV: process.env.NODE_ENV, API_KEY_PEPPER: process.env.API_KEY_PEPPER };
    process.env.NODE_ENV = 'production';
    process.env.API_KEY_PEPPER = 'a'.repeat(64);
    resetEnvCache();
    try {
      await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow(
        /Refusing to start in production: API_KEY_PEPPER/,
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetEnvCache();
    }
  });
});
