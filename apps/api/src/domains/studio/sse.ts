// Writes the Studio stream protocol to the raw response and turns a closed connection into an
// AbortSignal ("stop generation").
import type { ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { StudioStreamEvent } from '@muxai/contracts';

const logger = new Logger('Studio');

export function abortOnClose(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) gone.abort();
  });
  return gone.signal;
}

/**
 * Pulls the first event before committing to a stream, so a refusal becomes a normal error
 * response. After the client leaves, the generator is still drained so the answer is recorded.
 */
export async function sendEventStream(
  reply: FastifyReply,
  events: AsyncGenerator<StudioStreamEvent, void, undefined>,
): Promise<void> {
  let step = await events.next();
  reply.hijack();
  const { raw } = reply;
  // Headers set by hooks (CORS, security, request ID) live on `reply`, not on the raw response.
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) raw.setHeader(name, value);
  }
  if (!raw.destroyed) {
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
  }
  try {
    for (; !step.done; step = await events.next()) {
      await write(raw, `event: ${step.value.type}\ndata: ${JSON.stringify(step.value)}\n\n`);
    }
  } catch (error) {
    logger.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    await write(
      raw,
      `event: error\ndata: ${JSON.stringify({ type: 'error', code: 'INTERNAL_ERROR', message: 'Internal server error', details: {} })}\n\n`,
    );
  } finally {
    raw.end();
  }
}

/** Respects backpressure; does nothing once the client is gone. */
async function write(raw: ServerResponse, frame: string): Promise<void> {
  if (raw.destroyed || raw.write(frame)) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      raw.off('drain', done);
      raw.off('close', done);
      resolve();
    };
    raw.on('drain', done);
    raw.on('close', done);
  });
}
