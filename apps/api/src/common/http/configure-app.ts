// HTTP hardening shared by main.ts and the integration tests, so tests exercise the real stack.
//
// Streaming handlers may write through `reply.raw`: headers set by the plugins below are copied
// to the raw response before the handler runs, and nothing here buffers or compresses bodies.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
// Adds request.file() / request.parts() to the FastifyRequest type.
import type {} from '@fastify/multipart';
import { LogController, type FastifyRequest } from 'fastify';
import type { DestinationStream, Logger } from 'pino';
import type { Env } from '@muxai/config';
import { CSRF_HEADER, REQUEST_ID_HEADER } from '@muxai/contracts';
import { createLogger, PinoNestLogger } from '../logging/logger.ts';
import { runWithRequestContext } from '../request-context.ts';

const MIB = 1024 * 1024;
export const DEFAULT_BODY_LIMIT = 1 * MIB;
/** Inline base64 images and documents on model endpoints. */
export const MODEL_BODY_LIMIT = 20 * MIB;
export const UPLOAD_FILE_LIMIT = 20 * MIB;

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

function isApiPath(url: string): boolean {
  return url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');
}

export interface HttpStack {
  adapter: FastifyAdapter;
  logger: Logger;
}

export function createHttpStack(env: Env, logDestination?: DestinationStream): HttpStack {
  const logger = createLogger(env.LOG_LEVEL, logDestination);
  const adapter = new FastifyAdapter({
    loggerInstance: logger,
    trustProxy: false,
    bodyLimit: DEFAULT_BODY_LIMIT,
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    requestIdHeader: false,
    genReqId: (request: IncomingMessage) => {
      const provided = request.headers[REQUEST_ID_HEADER];
      return typeof provided === 'string' && REQUEST_ID.test(provided) ? provided : randomUUID();
    },
    multipart: { limits: { fileSize: UPLOAD_FILE_LIMIT, files: 5, fields: 50, fieldSize: 64 * 1024, parts: 60 } },
  });
  // Registered before Nest maps its routes, so it sees every one of them.
  adapter.getInstance().addHook('onRoute', (route) => {
    if (/^\/(v1|v1beta|api\/studio)(\/|$)/.test(route.url)) route.bodyLimit ??= MODEL_BODY_LIMIT;
  });
  return { adapter, logger };
}

/** Call once, before `app.init()` / `app.listen()`. */
export async function configureApp(app: NestFastifyApplication, env: Env, logger: Logger): Promise<void> {
  app.useLogger(new PinoNestLogger(logger));
  const webOrigin = new URL(env.WEB_ORIGIN).origin;

  // Credentialed CORS for the web app on /api only; other surfaces get no CORS headers.
  app.enableCors({
    delegator: (request: FastifyRequest, callback: (error: Error | null, options?: object) => void) => {
      callback(
        null,
        isApiPath(request.url)
          ? {
              origin: [webOrigin],
              credentials: true,
              methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
              allowedHeaders: ['content-type', CSRF_HEADER, REQUEST_ID_HEADER],
              exposedHeaders: [REQUEST_ID_HEADER, 'retry-after', 'content-disposition'],
              maxAge: 600,
            }
          : { origin: false },
      );
    },
  });

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] },
    },
    // The web app is same-site but cross-origin (different port).
    crossOriginResourcePolicy: { policy: 'same-site' },
    strictTransportSecurity: env.API_PUBLIC_URL.startsWith('https:'),
  });
  await app.register(fastifyCookie);

  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', (request, reply, done) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    if (isApiPath(request.url)) reply.header('cache-control', 'no-store');
    done();
  });
  // After body parsing: async context entered earlier is lost on the socket's stream events.
  fastify.addHook('preValidation', (request, reply, done) => {
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    runWithRequestContext({ requestId: request.id, ip: request.ip }, done);
  });
}
