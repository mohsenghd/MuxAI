import { GatewayError } from '@muxai/contracts';
import type { z } from 'zod';

export function invalid(message: string, param: string | null): GatewayError {
  return new GatewayError('invalid_request', message, param === null ? {} : { param });
}

export function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (acc, key) =>
      typeof key === 'number' ? `${acc}[${key}]` : acc ? `${acc}.${String(key)}` : String(key),
    '',
  );
}

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const param = issue && issue.path.length > 0 ? formatPath(issue.path) : null;
  throw invalid(
    param
      ? `Invalid value for '${param}': ${issue?.message}`
      : 'The request body must be a JSON object.',
    param,
  );
}

/** Names of parameters that were sent but have no effect; safe to put into a header. */
export function unknownParameters(
  input: Record<string, unknown>,
  understood: ReadonlySet<string>,
  /** Of the object the parameters are in, e.g. `text.`. */
  prefix = '',
): string[] {
  return Object.keys(input)
    .filter((key) => !understood.has(key) && input[key] !== null)
    .filter((key) => /^[a-zA-Z0-9_.-]{1,64}$/.test(key))
    .map((key) => `${prefix}${key}`)
    .slice(0, 32);
}

const BASE64_IMAGE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/;
export function parseImageDataUrl(url: string): { mediaType: string; base64: string } | null {
  const match = BASE64_IMAGE.exec(url);
  return match ? { mediaType: match[1] as string, base64: match[2] as string } : null;
}
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && URL.canParse(url);
}

/**
 * Tool arguments as the object some protocols need. Arguments that are not a JSON object are passed on
 * under a marker key: the caller paid for them and its own schema check will reject them.
 */
export function toArgumentsObject(args: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(args || '{}');
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // reported below
  }
  return { _invalid_arguments: args };
}
