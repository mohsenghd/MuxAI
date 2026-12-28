// Typed client for the session-authenticated `/api` surface.
import { apiErrorSchema, CSRF_HEADER, meResponseSchema, type ApiPage } from '@muxai/contracts';
import { z } from 'zod';
import { API_URL } from './url.ts';

export { API_URL };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Held in memory only; never written to browser storage. */
let csrfToken: string | null = null;
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

/** Asks for a second-factor code; resolves true once the session is proven again. */
type StepUpHandler = () => Promise<boolean>;
let stepUpHandler: StepUpHandler | null = null;
let steppingUp: Promise<boolean> | null = null;
export function setStepUpHandler(handler: StepUpHandler | null): void {
  stepUpHandler = handler;
}

const validate = process.env.NODE_ENV !== 'production';

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Login has no session yet, so it carries no CSRF token. */
  csrf?: boolean;
}

async function send(path: string, options: RequestOptions, retried = false, proven = false): Promise<unknown> {
  const { method = 'GET', body, signal, csrf = method !== 'GET' } = options;
  const headers: Record<string, string> = { accept: 'application/json' };
  // A FormData body (file upload) sets its own multipart content type.
  const form = typeof FormData !== 'undefined' && body instanceof FormData;
  if (body !== undefined && !form) headers['content-type'] = 'application/json';
  if (csrf) {
    if (!csrfToken) {
      const me = (await send('/api/me', {})) as { data?: unknown };
      setCsrfToken(meResponseSchema.parse(me.data).csrfToken);
    }
    headers[CSRF_HEADER] = csrfToken!;
  }

  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
      credentials: 'include',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'NETWORK_ERROR', 'The API could not be reached');
  }

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(payload);
    if (parsed.success) {
      const { code, message, details } = parsed.data.error;
      // The token rotates with the session; fetch the current one and repeat once.
      // The server rejected the request before doing anything, so repeating is safe.
      if (code === 'CSRF_INVALID' && csrf && !retried) {
        csrfToken = null;
        return send(path, options, true, proven);
      }
      // A sensitive action needs a fresh second-factor code. The server refused before doing
      // anything, so the same request (same body, same idempotency key) is repeated once.
      if (code === 'SECOND_FACTOR_STEP_UP' && !proven && stepUpHandler) {
        // Requests refused at the same moment share one dialog.
        steppingUp ??= stepUpHandler().finally(() => (steppingUp = null));
        if (await steppingUp) return send(path, options, retried, true);
      }
      throw new ApiError(response.status, code, message, details);
    }
    throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText);
  }
  return payload;
}

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  if (!validate) return value as T;
  const result = schema.safeParse(value);
  if (!result.success) {
    console.error('API response does not match the contract', result.error.issues);
    throw new ApiError(200, 'CONTRACT_MISMATCH', 'Unexpected response from the API');
  }
  return result.data;
}

export async function apiData<T>(path: string, schema: z.ZodType<T>, options: RequestOptions = {}): Promise<T> {
  const payload = (await send(path, options)) as { data?: unknown } | null;
  return check(schema, payload?.data);
}

export async function apiPage<T>(
  path: string,
  item: z.ZodType<T>,
  query: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<ApiPage<T>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  const suffix = params.size ? `?${params}` : '';
  const payload = await send(`${path}${suffix}`, { signal });
  return check(z.object({ data: z.array(item), nextCursor: z.string().nullable() }), payload) as ApiPage<T>;
}

/** Complete option sets and active rate cards must not silently stop at a page boundary. */
export async function apiAllPages<T>(
  path: string,
  item: z.ZodType<T>,
  query: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<ApiPage<T>> {
  const data: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await apiPage(path, item, { ...query, limit: 100, cursor }, signal);
    data.push(...page.data);
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error('Repeated page cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return { data, nextCursor: null };
}
