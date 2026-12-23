// Error envelopes of the `/v1` surface. The filters are bound on the controllers; the renderers are
// registered with the global filter for errors raised before a controller is chosen.
import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  AppError,
  BillingError,
  GatewayError,
  REQUEST_ID_HEADER,
  type GatewayErrorCode,
} from '@muxai/contracts';
import {
  billingToGatewayError,
  errorHeaders,
  toAnthropicError,
  toGeminiError,
  toOpenAiError,
} from '@muxai/gateway';
import { registerErrorRenderer } from '../../common/http/error-renderer.registry.ts';
import { describeError } from '../../common/logging/redact.ts';

const logger = new Logger('DialectErrors');

const CODE_BY_STATUS: Record<number, GatewayErrorCode> = {
  401: 'invalid_api_key',
  403: 'permission_denied',
  429: 'limit_exceeded',
};
/** Framework messages can echo the URL or the body, so they are replaced. */
const MESSAGE_BY_STATUS: Record<number, string> = {
  400: 'The request could not be parsed. Send a valid JSON body.',
  401: 'Missing, invalid, revoked or expired API key.',
  403: 'Not allowed.',
  404: 'Unknown request URL. Check the path and the HTTP method.',
  405: 'This HTTP method is not supported here.',
  413: 'The request body is too large.',
  415: 'Unsupported content type. Send application/json.',
  429: 'Too many requests.',
};

function normalize(exception: unknown): { error: GatewayError; status: number } {
  if (exception instanceof BillingError) return normalize(billingToGatewayError(exception));
  if (exception instanceof GatewayError) return { error: exception, status: exception.httpStatus };
  const status = clientErrorStatus(exception);
  if (status !== null) {
    const message =
      exception instanceof AppError
        ? exception.message
        : (MESSAGE_BY_STATUS[status] ?? 'The request could not be processed.');
    return {
      error: new GatewayError(CODE_BY_STATUS[status] ?? 'invalid_request', message),
      status,
    };
  }
  logger.error(describeError(exception));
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

type Envelope = (error: GatewayError, status: number, reply: FastifyReply) => object;

function send(reply: FastifyReply, exception: unknown, envelope: Envelope): void {
  if (reply.sent || reply.raw.headersSent || reply.raw.destroyed) return;
  const { error, status } = normalize(exception);
  void reply
    .status(status)
    .headers(errorHeaders(error, new Date()))
    .send(envelope(error, status, reply));
}

export function sendOpenAiError(reply: FastifyReply, exception: unknown): void {
  send(reply, exception, toOpenAiError);
}

export function sendAnthropicError(reply: FastifyReply, exception: unknown): void {
  send(reply, exception, (error, status) => {
    const requestId = reply.getHeader(REQUEST_ID_HEADER);
    return toAnthropicError(error, typeof requestId === 'string' ? requestId : undefined, status);
  });
}

export function sendGeminiError(reply: FastifyReply, exception: unknown): void {
  send(reply, exception, toGeminiError);
}

/** The body the synchronous endpoint would have answered with. */
export function renderDialectError(
  exception: unknown,
  anthropic: boolean,
): { status: number; body: unknown } {
  const { error, status } = normalize(exception);
  return { status, body: anthropic ? toAnthropicError(error) : toOpenAiError(error) };
}

/** Order matters: the first matching pattern wins. */
export function registerDialectErrors(): void {
  registerErrorRenderer(/^\/v1\/messages(\/|$)/, sendAnthropicError);
  registerErrorRenderer(/^\/v1beta(\/|$)/, sendGeminiError);
  registerErrorRenderer(/^\/v1(\/|$)/, sendOpenAiError);
}

@Catch()
export class OpenAiErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    sendOpenAiError(host.switchToHttp().getResponse<FastifyReply>(), exception);
  }
}

@Catch()
export class GeminiErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    sendGeminiError(host.switchToHttp().getResponse<FastifyReply>(), exception);
  }
}

@Catch()
export class AnthropicErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    sendAnthropicError(host.switchToHttp().getResponse<FastifyReply>(), exception);
  }
}
