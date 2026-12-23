import type { ServerResponse } from 'node:http';
import type { FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import { GatewayError, REQUEST_ID_HEADER } from '@muxai/contracts';
import type { CanonicalStreamEvent } from '@muxai/contracts';
import { describeError } from '../../common/logging/redact.ts';

/** Names request parameters that were accepted but have no effect. */
export const IGNORED_PARAMETERS_HEADER = 'x-muxai-ignored-parameters';

/** Adds to the header; empty lists leave it out. */
export function reportIgnored(reply: FastifyReply, parameters: readonly string[]): void {
  if (parameters.length === 0) return;
  const earlier = reply.getHeader(IGNORED_PARAMETERS_HEADER);
  void reply.header(
    IGNORED_PARAMETERS_HEADER,
    [...(earlier ? [String(earlier)] : []), ...parameters].join(','),
  );
}

/**
 * Identity and lifetime of one customer API request. The ID is always generated here: a
 * client-supplied value must not become a billing idempotency key.
 */
export function beginRequest(reply: FastifyReply): { requestId: string; signal: AbortSignal } {
  const requestId = `req_${nanoid(24)}`;
  void reply.header(REQUEST_ID_HEADER, requestId);
  const gone = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) gone.abort();
  });
  return { requestId, signal: gone.signal };
}

/**
 * Sends the events as server-sent events. Failures before the first event throw, so they still get
 * a real HTTP status; later ones are part of the stream.
 */
export async function streamEvents(
  reply: FastifyReply,
  events: AsyncGenerator<CanonicalStreamEvent, void, undefined>,
  serialize: (event: CanonicalStreamEvent) => string,
  logError: (message: string) => void,
): Promise<void> {
  const first = await events.next();
  reply.hijack();
  if (first.done) return; // the client left before any content; there is nobody to answer
  const { raw } = reply;
  // Headers set by hooks (CORS, security, request ID) live on `reply`, not on the raw response.
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) raw.setHeader(name, value);
  }
  raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  try {
    for (
      let step: IteratorResult<CanonicalStreamEvent, void> = first;
      !step.done;
      step = await events.next()
    ) {
      const frame = serialize(step.value);
      if (frame !== '' && !(await write(raw, frame))) break;
    }
  } catch (error) {
    logError(describeError(error));
    const internal = new GatewayError('internal_error', 'Internal server error.');
    await write(raw, serialize({ type: 'error', error: internal }));
  } finally {
    // Settles if the loop was left early.
    await events.return().catch(() => undefined);
    raw.end();
  }
}

/** Respects backpressure. False when the client is gone. */
async function write(raw: ServerResponse, frame: string): Promise<boolean> {
  if (raw.destroyed) return false;
  if (raw.write(frame)) return true;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      raw.off('drain', done);
      raw.off('close', done);
      resolve();
    };
    raw.on('drain', done);
    raw.on('close', done);
  });
  return !raw.destroyed;
}
