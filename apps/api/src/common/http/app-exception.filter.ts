// Global error envelope for the `/api` surface: { error: { code, message, details? } }.
// Owner: ORION (scaffolded by ASTRA). `/v1` dialect envelopes are produced by the gateway
// domain's own filter, which must be bound on its controllers and takes precedence there.
import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, BillingError, GatewayError } from '@muxai/contracts';
import { asDatabaseConflict } from '../database-conflict.ts';
import { describeError, redactUrl } from '../logging/redact.ts';
import { findErrorRenderer } from './error-renderer.registry.ts';

const BILLING_STATUS: Record<string, number> = {
  INSUFFICIENT_CREDIT: 402,
  ALLOWANCE_EXHAUSTED: 402,
  NO_ACTIVE_SUBSCRIPTION: 402,
  BUDGET_EXCEEDED: 429,
  SPENDING_CAP_REACHED: 429,
  MODEL_NOT_PRICED: 400,
  MODEL_NOT_IN_PLAN: 403,
  WORKSPACE_SUSPENDED: 403,
  RESERVATION_NOT_FOUND: 404,
};

@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('AppExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    if (reply.sent || reply.raw.headersSent) return;

    const retryAfter = retryAfterSeconds(exception);
    if (retryAfter !== null) void reply.header('retry-after', String(retryAfter));

    const render = findErrorRenderer(host.switchToHttp().getRequest<FastifyRequest>().url);
    if (render) {
      // The renderer decides what the client sees; unexpected faults are still logged here.
      if (!isExpected(exception)) this.logger.error(describeError(exception));
      render(reply, exception);
      return;
    }

    if (exception instanceof AppError) {
      void reply.status(exception.status).send({
        error: { code: exception.code, message: exception.message, details: exception.details },
      });
      return;
    }
    if (exception instanceof BillingError) {
      void reply.status(BILLING_STATUS[exception.code] ?? 400).send({
        error: { code: exception.code, message: exception.message, details: exception.details },
      });
      return;
    }
    if (exception instanceof GatewayError) {
      void reply.status(exception.httpStatus).send({
        error: { code: exception.code.toUpperCase(), message: exception.message, details: exception.details },
      });
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      // A framework 5xx is a fault like any other: its text is for the log, not for the client.
      if (status >= 500) {
        this.logger.error(describeError(exception));
        void reply.status(status).send({ error: { code: `HTTP_${status}`, message: 'Internal server error' } });
        return;
      }
      void reply.status(status).send({
        error: { code: status === 404 ? 'NOT_FOUND' : `HTTP_${status}`, message: redactUrl(exception.message) },
      });
      return;
    }
    // Client errors raised by Fastify plugins inside a handler, e.g. an oversized upload.
    const fastifyStatus = fastifyClientErrorStatus(exception);
    if (fastifyStatus !== null) {
      void reply.status(fastifyStatus).send({
        error: { code: `HTTP_${fastifyStatus}`, message: redactUrl((exception as Error).message) },
      });
      return;
    }
    const conflict = asDatabaseConflict(exception);
    if (conflict) {
      // Expected to be rare: a lock order that is wrong somewhere shows here first.
      this.logger.warn(describeError(exception));
      void reply.status(conflict.status).send({ error: { code: conflict.code, message: conflict.message } });
      return;
    }
    // Never leak internals. The request ID in the log line correlates with the response header.
    this.logger.error(describeError(exception));
    void reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  }
}

function fastifyClientErrorStatus(exception: unknown): number | null {
  if (!(exception instanceof Error) || !('code' in exception) || !('statusCode' in exception)) return null;
  const { code, statusCode } = exception;
  const isClientError = typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
  return typeof code === 'string' && code.startsWith('FST_') && isClientError ? statusCode : null;
}

function retryAfterSeconds(exception: unknown): number | null {
  if (!(exception instanceof AppError || exception instanceof GatewayError)) return null;
  const value = exception.details?.retryAfterSeconds;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.ceil(value) : null;
}

function isExpected(exception: unknown): boolean {
  return (
    exception instanceof AppError ||
    exception instanceof BillingError ||
    exception instanceof GatewayError ||
    exception instanceof HttpException ||
    fastifyClientErrorStatus(exception) !== null
  );
}
