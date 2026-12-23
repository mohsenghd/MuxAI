// Scriptable local HTTP server speaking the OpenAI Chat Completions protocol. Tests only.
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type MockStep =
  | { data: unknown }
  | { raw: string }
  | { bytes: Uint8Array }
  | { waitMs: number }
  /** Cut the TCP connection. */
  | { destroy: true }
  /** Keep the connection open and silent until the client leaves. */
  | { hang: true };

export interface MockResponse {
  status?: number;
  headers?: Record<string, string>;
  /** Non-streaming body. */
  json?: unknown;
  /** SSE script; `[DONE]` is not added automatically. */
  steps?: MockStep[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
  /** The body as it arrived. */
  text: string;
  /** Resolves when the client closed the connection before the response finished. */
  clientAborted: Promise<void>;
}

export interface MockUpstream {
  baseUrl: string;
  requests: RecordedRequest[];
  /** Queue the response of the next request. Without one the server answers 500. */
  enqueue(response: MockResponse): void;
  /** Drop the queued responses that nobody asked for. */
  discard(): void;
  close(): Promise<void>;
}

export const DONE: MockStep = { raw: 'data: [DONE]\n\n' };

export function chunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): MockStep {
  return {
    data: {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      usage: null,
    },
  };
}

export function usageChunk(usage: Record<string, unknown>): MockStep {
  return {
    data: {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock',
      choices: [],
      usage,
    },
  };
}

export async function startMockUpstream(port = 0): Promise<MockUpstream> {
  const queue: MockResponse[] = [];
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text = '';
    for await (const part of req) text += String(part);
    let left = false;
    const clientAborted = new Promise<void>((resolve) => {
      res.on('close', () => {
        left = true;
        if (!res.writableFinished) resolve();
      });
    });
    requests.push({
      method: req.method ?? '',
      path: req.url ?? '',
      headers: req.headers,
      body: req.headers['content-type']?.startsWith('multipart/')
        ? { multipart: text }
        : req.headers['content-type'] === 'application/x-www-form-urlencoded'
          ? Object.fromEntries(new URLSearchParams(text))
          : text
            ? (JSON.parse(text) as Record<string, unknown>)
            : {},
      text,
      clientAborted,
    });
    const response = queue.shift() ?? {
      status: 500,
      json: { error: { message: 'no scripted response' } },
    };
    if (response.steps === undefined) {
      res.writeHead(response.status ?? 200, {
        'content-type': 'application/json',
        ...response.headers,
      });
      res.end(JSON.stringify(response.json ?? {}));
      return;
    }
    res.writeHead(response.status ?? 200, {
      'content-type': 'text/event-stream',
      ...response.headers,
    });
    res.flushHeaders();
    for (const step of response.steps) {
      if (left) return;
      if ('waitMs' in step) await new Promise((resolve) => setTimeout(resolve, step.waitMs));
      else if ('raw' in step) res.write(step.raw);
      else if ('bytes' in step) res.write(step.bytes);
      else if ('data' in step) res.write(`data: ${JSON.stringify(step.data)}\n\n`);
      else if ('hang' in step) {
        await clientAborted;
        return;
      } else {
        // Give the bytes already written a chance to leave before resetting the socket.
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.destroy();
        return;
      }
    }
    res.end();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    enqueue: (response) => void queue.push(response),
    discard: () => void queue.splice(0),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
