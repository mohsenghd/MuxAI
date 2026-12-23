import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AppError, BillingError, GatewayError, type GatewayErrorCode } from '@muxai/contracts';
import { billingToGatewayError, openAiErrorHeaders, toOpenAiError } from '@muxai/gateway';

const logger = new Logger('OpenAiErrorFilter');

const CODE_BY_STATUS: Record<number, GatewayErrorCode> = {
  401: 'invalid_api_key',
  403: 'permission_denied',
  429: 'limit_exceeded',
};

function normalize(exception: unknown): { error: GatewayError; status: number } {
  if (exception instanceof BillingError) return normalize(billingToGatewayError(exception));
  if (exception instanceof GatewayError) return { error: exception, status: exception.httpStatus };
  const status = clientErrorStatus(exception);
  if (status !== null) {
    // Unknown path, malformed JSON, body too large: keep the status, which has no gateway code.
    return {
      error: new GatewayError(
        CODE_BY_STATUS[status] ?? 'invalid_request',
        (exception as Error).message,
      ),
      status,
    };
  }
  logger.error(
    exception instanceof Error ? (exception.stack ?? exception.message) : String(exception),
  );
  return { error: new GatewayError('internal_error', 'Internal server error.'), status: 500 };
}

function clientErrorStatus(exception: unknown): number | null {
  let status: unknown = null;
  if (exception instanceof AppError) status = exception.status;
  else if (exception instanceof HttpException) status = exception.getStatus();
  else if (
    exception instanceof Error &&
    'code' in exception &&
    String(exception.code).startsWith('FST_')
  ) {
    status = 'statusCode' in exception ? exception.statusCode : null;
  }
  return typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

/**
 * Renders any exception in the OpenAI envelope. Exported for the global filter, which is the only
 * one that sees errors raised before a `/v1` handler is chosen (malformed JSON, body too large,
 * unknown path).
 */
export function sendOpenAiError(reply: FastifyReply, exception: unknown): void {
  if (reply.sent || reply.raw.headersSent || reply.raw.destroyed) return;
  const { error, status } = normalize(exception);
  void reply
    .status(status)
    .headers(openAiErrorHeaders(error, new Date()))
    .send(toOpenAiError(error));
}

/** Bound on the `/v1` controllers; takes precedence over the global `/api` envelope there. */
@Catch()
export class OpenAiErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    sendOpenAiError(host.switchToHttp().getResponse<FastifyReply>(), exception);
  }
}
