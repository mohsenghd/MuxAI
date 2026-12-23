// Global error envelope for the `/api` surface: { error: { code, message, details? } }.
// Owner: ORION (scaffolded by ASTRA). `/v1` dialect envelopes are produced by the gateway
// domain's own filter, which must be bound on its controllers and takes precedence there.
import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AppError, BillingError, GatewayError } from '@muxai/contracts';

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
      void reply.status(status).send({
        error: { code: status === 404 ? 'NOT_FOUND' : `HTTP_${status}`, message: exception.message },
      });
      return;
    }
    // Never leak internals. The request ID in the log line correlates with the response header.
    this.logger.error(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
    void reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  }
}
