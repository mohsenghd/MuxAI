// HTTP plumbing shared by the provider adapters: destination policy, deadlines, bounded reads and one
// classification of failures. Upstream messages are never passed on.
import { createParser } from 'eventsource-parser';
import type { EventSourceMessage } from 'eventsource-parser';
import type { ProviderKind, UpstreamContext } from '@muxai/contracts';
import { assertUpstreamAllowed } from '../destination.ts';
import { isInteractivePlanAddress } from '../supply/profiles/index.ts';
import type { GatewayMode, HostLookup } from '../destination.ts';
import { UpstreamError } from '../errors.ts';
import { withoutSecrets } from '../secrets.ts';
import { upstreamFetch } from './connection.ts';

export interface HttpAdapterConfig {
  mode: GatewayMode;
  kind?: ProviderKind;
  /** Test seam for DNS. */
  lookup?: HostLookup;
  /** Reads what a supplier's error answer says beyond its status: its own codes, quota headers. */
  readError?: (answer: ErrorAnswer, error: UpstreamError) => UpstreamError;
}

/** A supplier's own error answer. The body is for parsers only and never leaves the adapter. */
export interface ErrorAnswer {
  /** `null` for an error inside a stream that had begun with 200. */
  status: number | null;
  headers: Headers;
  body: string;
}

const MAX_ERROR_BODY = 16 * 1024;
export const MAX_JSON_BODY = 16 * 1024 * 1024;
const MAX_SSE_BUFFER = 4 * 1024 * 1024;

export function notConfigured(detail: string): UpstreamError {
  return new UpstreamError(
    'provider_not_configured',
    'The provider for this model is not configured.',
    { reachedProvider: false, affectsHealth: false, detail },
  );
}

/** The API key of the route; `null` only when the operator declared that none is needed. */
export function apiKeyOf(ctx: UpstreamContext): string | null {
  return ctx.options.requiresApiKey === false
    ? ctx.credentials.apiKey || null
    : credentialOf(ctx, 'apiKey');
}

export function credentialOf(ctx: UpstreamContext, name: string): string {
  const value = ctx.credentials[name];
  if (!value) throw notConfigured(`missing ${name} credential`);
  return value;
}

/** What the request needs and this provider cannot do; another route may. */
export function notOffered(message: string, detail: string): UpstreamError {
  return new UpstreamError('capability_unsupported', message, {
    reachedProvider: false,
    affectsHealth: false,
    detail,
  });
}

/** For requests whose headers depend on the final address or have to be fetched first. */
export type InitFor = (url: URL) => RequestInit | Promise<RequestInit>;

export interface UpstreamCall {
  deadline: AbortSignal;
  /** The route's credentials and what was derived from them for this call, such as a token. */
  secrets: string[];
  /** Rejects with UpstreamError for every non-2xx answer. */
  send(path: string, init: RequestInit | InitFor): Promise<Response>;
}

export function openCall(ctx: UpstreamContext, config: HttpAdapterConfig): UpstreamCall {
  const deadline = AbortSignal.timeout(ctx.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  const secrets = Object.values(ctx.credentials);
  return {
    deadline,
    secrets,
    async send(path, init) {
      const url = await endpoint(ctx, path, config);
      const request = typeof init === 'function' ? await init(new URL(url)) : init;
      const authorization = new Headers(request.headers).get('authorization');
      if (authorization) secrets.push(authorization.replace(/^\S+ /, ''));
      const response = await upstreamFetch(url, { ...request, signal }, config);
      if (!response.ok) {
        const body = await readLimited(response, MAX_ERROR_BODY).catch(() => '');
        const error = errorFromAnswer(response, body);
        const { status, headers } = response;
        throw config.readError?.({ status, headers, body }, error) ?? error;
      }
      return response;
    },
  };
}

export const jsonPost = (headers: Record<string, string>, body: unknown): RequestInit => ({
  method: 'POST',
  headers: { ...headers, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function endpoint(
  ctx: UpstreamContext,
  path: string,
  config: HttpAdapterConfig,
): Promise<string> {
  // The address as it is called, so that no option of a provider leads there either.
  if (isInteractivePlanAddress(`${ctx.baseUrl.replace(/\/+$/, '')}${path}`))
    throw new UpstreamError(
      'provider_not_configured',
      'The provider for this model is not configured.',
      { reachedProvider: false, detail: 'address of a plan limited to interactive use' },
    );
  try {
    const url = await assertUpstreamAllowed(ctx.baseUrl, config.mode, config.lookup);
    return `${url.href.replace(/\/+$/, '')}${path}`;
  } catch (error) {
    throw new UpstreamError('upstream_error', 'The model provider could not be reached.', {
      reachedProvider: false,
      detail: error instanceof Error ? error.message : 'destination rejected',
    });
  }
}

/** The rest of the answer is not read, unless the supplier had already closed the stream. */
export function malformed(detail: string, stoppedByUs = true): UpstreamError {
  return new UpstreamError('upstream_error', 'The model provider returned an invalid response.', {
    detail,
    stoppedByUs,
  });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw malformed('invalid JSON from upstream');
  }
}

/** Failures where the connection was provably never established. */
const NOT_REACHED = new Set([
  'DESTINATION_REFUSED',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Every failure of an adapter's call leaves through here, so this is where whatever the upstream
 * said is freed of the credentials it was called with.
 */
export function classify(error: unknown, { deadline, secrets }: UpstreamCall): UpstreamError {
  if (error instanceof UpstreamError) return withoutSecrets(error, secrets);
  if (deadline.aborted) {
    return new UpstreamError('upstream_timeout', 'The model provider did not respond in time.', {
      attemptResult: 'timeout',
      detail: 'total timeout',
    });
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new UpstreamError('upstream_error', 'The request was cancelled.', {
      attemptResult: 'aborted',
      failover: false,
    });
  }
  const cause =
    error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code =
    typeof cause?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(cause.code)
      ? cause.code
      : 'unknown';
  return new UpstreamError('upstream_error', 'The model provider could not be reached.', {
    reachedProvider: !NOT_REACHED.has(code),
    detail: `network error: ${code}`,
    // Our client's own limit for silence during an answer.
    stoppedByUs: code === 'UND_ERR_BODY_TIMEOUT',
  });
}

/** Reads at most `limit` bytes; anything beyond is dropped and the connection released. */
export async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    text += decoder.decode(chunk, { stream: true });
    if (size >= limit) break;
  }
  return text;
}

function errorFromAnswer(response: Response, body: string): UpstreamError {
  const { status } = response;
  // Provider messages can echo keys, organization IDs or prompt text: keep only the short
  // machine-readable code.
  const code = upstreamCode(body) || awsErrorType(response, body);
  const detail = [`HTTP ${status}`, code].filter(Boolean).join(' ');

  // AWS documents ThrottlingException with both 429 and 400.
  if (status === 429 || code === 'ThrottlingException') {
    const seconds = Number(response.headers.get('retry-after'));
    return new UpstreamError('upstream_error', 'The model provider is temporarily at capacity.', {
      attemptResult: 'rate_limited',
      answeredStatus: status,
      detail,
      ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: Math.ceil(seconds) } : {}),
    });
  }
  if (status === 400 || status === 413 || status === 422) {
    // The request itself was refused; another supplier would not help.
    return new UpstreamError(
      'invalid_request',
      'The model provider rejected the request as invalid.',
      {
        failover: false,
        answeredStatus: status,
        detail,
      },
    );
  }
  if (status === 408 || status === 504) {
    return new UpstreamError('upstream_timeout', 'The model provider did not respond in time.', {
      attemptResult: 'timeout',
      answeredStatus: status,
      detail,
    });
  }
  return new UpstreamError('upstream_error', 'The model provider returned an error.', {
    answeredStatus: status,
    detail,
  });
}

/**
 * `x-amzn-errortype: namespace#ThrottlingException:http://...`, or `__type` in the body.
 * https://smithy.io/2.0/aws/protocols/aws-restjson1-protocol.html
 */
function awsErrorType(response: Response, body: string): string {
  const inBody = /"__type"\s*:\s*"([^"]{1,200})"/.exec(body)?.[1];
  const name = (response.headers.get('x-amzn-errortype') ?? inBody ?? '')
    .split(':')[0]
    ?.replace(/^.*?#/, '')
    .trim();
  return name && /^[a-zA-Z]{1,64}$/.test(name) ? name : '';
}

export function upstreamCode(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    // Google wraps errors of a streaming call in an array.
    const holder: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = isRecord(holder) && isRecord(holder.error) ? holder.error : {};
    const code = [error.code, error.status, error.type].find((v) => typeof v === 'string');
    return typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(code) ? code : '';
  } catch {
    return '';
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Data of each server-sent event, in order. */
export async function* sseMessages(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<string, void, undefined> {
  const queue: EventSourceMessage[] = [];
  let overflow = false;
  const parser = createParser({
    onEvent: (event) => queue.push(event),
    onError: (error) => {
      if (error.type === 'max-buffer-size-exceeded') overflow = true;
    },
    maxBufferSize: MAX_SSE_BUFFER,
  });
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    parser.feed(decoder.decode(bytes, { stream: true }));
    if (overflow) throw malformed('SSE event too large');
    for (let event = queue.shift(); event; event = queue.shift()) yield event.data;
  }
}

export const endedEarly = (): UpstreamError =>
  new UpstreamError('upstream_error', 'The model provider ended the response unexpectedly.', {
    detail: 'stream closed before a finish reason',
  });

/** An authenticated GET that costs nothing. */
export async function checkHealth(
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
  path: string,
  headers: (
    ctx: UpstreamContext,
    url: URL,
  ) => Record<string, string> | Promise<Record<string, string>>,
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const startedAt = performance.now();
  const latency = (): number => Math.round(performance.now() - startedAt);
  const call = openCall(ctx, config);
  try {
    const response = await call.send(path, async (url) => ({
      headers: await headers(ctx, url),
    }));
    await response.body?.cancel();
    return { ok: true, latencyMs: latency() };
  } catch (error) {
    const failure = classify(error, call);
    return { ok: false, latencyMs: latency(), detail: failure.detail ?? failure.code };
  }
}
