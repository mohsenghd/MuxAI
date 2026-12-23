// Structured logging: one pino instance shared by Fastify (request lines) and Nest (Logger).
// Bodies are never logged. `streamWrite` scrubs the serialized line as a last line of defence.
import type { LoggerService } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { pino, type DestinationStream, type Logger } from 'pino';
import { currentRequestContext } from '../request-context.ts';
import { describeError, PINO_REDACT_PATHS, REDACTED, redactText, redactUrl } from './redact.ts';

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      redact: { paths: PINO_REDACT_PATHS, censor: REDACTED },
      serializers: {
        req: (request: FastifyRequest) => ({
          method: request.method,
          url: redactUrl(request.url),
          remoteAddress: request.ip,
        }),
        err: (error: unknown) => ({
          type: error instanceof Error ? error.name : typeof error,
          message: describeError(error),
        }),
      },
      hooks: { streamWrite: redactText },
    },
    destination ?? pino.destination({ dest: 1, sync: false }),
  );
}

/** Nest LoggerService on top of pino; adds the request ID of the current request. */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.write('trace', message, params);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(
    level: 'info' | 'error' | 'warn' | 'debug' | 'trace' | 'fatal',
    message: unknown,
    params: unknown[],
  ): void {
    // Nest passes the context name last.
    const strings = params.filter((p): p is string => typeof p === 'string');
    const context = strings.pop();
    const requestId = currentRequestContext()?.requestId;
    const text =
      message instanceof Error
        ? describeError(message)
        : typeof message === 'string'
          ? message
          : JSON.stringify(message);
    this.logger[level](
      {
        ...(context ? { context } : {}),
        ...(requestId ? { requestId } : {}),
        ...(strings.length > 0 ? { detail: strings.join('\n') } : {}),
      },
      redactText(text ?? String(message)),
    );
  }
}
