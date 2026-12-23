import { Controller, Get, HttpCode, HttpException, Logger, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public } from '../../src/common/auth/decorators.ts';
import { registerErrorRenderer } from '../../src/common/http/error-renderer.registry.ts';
import { startTestApp, type TestApp } from './helpers.ts';

@Public()
@Controller()
class ProbeController {
  private readonly logger = new Logger('Probe');

  @Get('api/_stream')
  async stream(@Res() reply: FastifyReply): Promise<void> {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    reply.raw.write('data: one\n\n');
    await new Promise((resolve) => setTimeout(resolve, 400));
    reply.raw.end('data: two\n\n');
  }

  @Get('api/_boom')
  boom(@Req() request: FastifyRequest): void {
    this.logger.log(`handling with ${request.headers.authorization ?? ''}`);
    throw new Error('exploded with Bearer abcdefghijklmnop');
  }

  @Post(['v1/_echo', '_dialect/echo', 'api/_echo'])
  @HttpCode(200)
  echo(): { ok: true } {
    return { ok: true };
  }

  @Post('api/_upload')
  @HttpCode(200)
  async upload(@Req() request: FastifyRequest): Promise<{ size: number }> {
    const file = await request.file();
    const buffer = await file?.toBuffer();
    return { size: buffer?.length ?? 0 };
  }
}

describe('HTTP stack', () => {
  let t: TestApp;
  let base: string;
  beforeAll(async () => {
    t = await startTestApp({ controllers: [ProbeController] });
    await t.app.listen({ port: 4100, host: '127.0.0.1' });
    base = 'http://127.0.0.1:4100';
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('accepts a sane request ID, replaces a hostile one and logs it', async () => {
    const ok = await t.app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'trace-12345' } });
    expect(ok.headers['x-request-id']).toBe('trace-12345');
    const bad = await t.app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'a b"}{' } });
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/_boom',
      headers: { 'x-request-id': 'boom-12345', authorization: 'Bearer supersecretvalue' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    const lines = t.logs().split('\n').filter((l) => l.includes('boom-12345'));
    expect(lines.length).toBeGreaterThanOrEqual(4); // incoming, handler, error, completed
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ requestId: 'boom-12345' });
    expect(t.logs()).not.toMatch(/supersecretvalue|abcdefghijklmnop/);
  });

  it('allows credentialed CORS for the web origin on /api only', async () => {
    const preflight = (url: string, origin: string) =>
      t.app.inject({
        method: 'OPTIONS',
        url,
        headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-muxai-csrf' },
      });
    const allowed = await preflight('/api/me/active-workspace', t.env.WEB_ORIGIN);
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe(t.env.WEB_ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const foreign = await preflight('/api/me/active-workspace', 'http://evil.example');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    const v1 = await t.app.inject({ method: 'POST', url: '/v1/_echo', headers: { origin: t.env.WEB_ORIGIN } });
    expect(v1.headers['access-control-allow-origin']).toBeUndefined();
    expect(v1.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('streams raw responses unbuffered and keeps the security and CORS headers', async () => {
    const res = await fetch(`${base}/api/_stream`, { headers: { origin: t.env.WEB_ORIGIN } });
    expect(res.headers.get('access-control-allow-origin')).toBe(t.env.WEB_ORIGIN);
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const reader = res.body?.getReader();
    const started = Date.now();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('data: one\n\n');
    expect(Date.now() - started).toBeLessThan(300);
    const second = await reader?.read();
    expect(new TextDecoder().decode(second?.value)).toBe('data: two\n\n');
  });

  it('bounds bodies: 1 MiB by default, 20 MiB on model routes, uploads by file size', async () => {
    const payload = { text: 'x'.repeat(2 * 1024 * 1024) };
    const small = await t.app.inject({ method: 'POST', url: '/api/_echo', payload });
    expect(small.statusCode).toBe(413);
    expect(small.headers['x-request-id']).toBeTruthy();
    expect((await t.app.inject({ method: 'POST', url: '/v1/_echo', payload })).statusCode).toBe(200);

    const upload = async (size: number) => {
      const form = new FormData();
      form.set('file', new Blob([new Uint8Array(size)]), 'proof.pdf');
      return fetch(`${base}/api/_upload`, { method: 'POST', body: form });
    };
    const fits = await upload(3 * 1024 * 1024);
    expect(await fits.json()).toEqual({ size: 3 * 1024 * 1024 });
    expect((await upload(21 * 1024 * 1024)).status).toBe(413);
  });

  it('answers malformed JSON and unknown routes with the envelope', async () => {
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/_echo',
      headers: { 'content-type': 'application/json' },
      payload: '{oops',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('HTTP_400');
    const missing = await t.app.inject({ method: 'GET', url: '/api/nope?key=mux_abcdefghijklmnop_1234567890123456789' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
    expect(missing.body).not.toContain('1234567890123456789');
  });

  it('lets a domain render errors for its own URL space, including malformed JSON and unknown paths', async () => {
    registerErrorRenderer(/^\/_dialect(\/|$)/, (reply, exception) => {
      const status = exception instanceof HttpException ? exception.getStatus() : 500;
      void reply.status(status).send({ custom: true, status });
    });
    const inject = (url: string, payload: string) =>
      t.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload });
    expect((await inject('/_dialect/echo', '{oops')).json()).toEqual({ custom: true, status: 400 });
    expect((await inject('/_dialect/missing?x=/api/', '{}')).json()).toEqual({ custom: true, status: 404 });
    expect((await inject('/api/missing?x=/_dialect', '{}')).json().error.code).toBe('NOT_FOUND');
    expect(() => registerErrorRenderer(/x/g, () => undefined)).toThrow();
  });
});
