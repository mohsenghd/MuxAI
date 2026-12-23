// Secret scrubbing for everything that can reach a log line or an audit entry.
export const REDACTED = '[redacted]';

const SENSITIVE_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'secret', 'password']);

/** Header names whose values never reach a log. */
export const SENSITIVE_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-muxai-csrf',
] as const;

/** pino `redact.paths` covering the shapes in which headers and credentials get logged. */
export const PINO_REDACT_PATHS: string[] = [
  ...SENSITIVE_HEADERS.flatMap((name) => {
    const key = `["${name}"]`;
    return [key, `*${key}`, `headers${key}`, `*.headers${key}`];
  }),
  ...['password', 'passwordHash', 'secret', 'token', 'apiKey', 'credentials'].flatMap((k) => [k, `*.${k}`]),
];

const API_KEY_SECRET = /\b(mux_[A-Za-z0-9]+)_[A-Za-z0-9_-]{16,}/g;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** `#token=` is the fragment of an invitation or reset link. */
const QUERY_SECRET = /([?&#](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"'\\]+/gi;

/** Login part of a URL, e.g. of DATABASE_URL or SMTP_URL. */
const URL_LOGIN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;

/** Remove API key secrets, authorization values, URL logins and secret URL parameters from free text. */
export function redactText(text: string): string {
  return text
    .replace(API_KEY_SECRET, `$1_${REDACTED}`)
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(URL_LOGIN, `$1${REDACTED}@`)
    .replace(QUERY_SECRET, `$1${REDACTED}`);
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll('+', ' '));
  } catch {
    return value;
  }
}

/** Redact secret query parameters, including percent-encoded parameter names. */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return redactText(url);
  const query = url
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = eq === -1 ? pair : pair.slice(0, eq);
      return SENSITIVE_QUERY_KEYS.has(decode(name).toLowerCase()) ? `${name}=${REDACTED}` : pair;
    })
    .join('&');
  return redactText(`${url.slice(0, q)}?${query}`);
}

/**
 * Loggable form of an error. Prisma messages embed query arguments (emails, hashes), so only
 * their name, code and stack frames are kept.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return redactText(String(error));
  if (error.name.startsWith('PrismaClient')) {
    const code = 'code' in error && typeof error.code === 'string' ? ` ${error.code}` : '';
    const frames = (error.stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n');
    return redactText(`${error.name}${code}\n${frames}`);
  }
  return redactText(error.stack ?? error.message);
}

const SENSITIVE_FIELD = /(secret|password|token|authorization|credential|cookie|verifier|api_?key$|private_?key)/i;

/** JSON-safe copy with secret-looking fields removed and bigint rendered as decimal strings. */
export function toSafeJson(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => toSafeJson(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = SENSITIVE_FIELD.test(key) && typeof item === 'string' ? REDACTED : toSafeJson(item, depth + 1);
    }
    return out;
  }
  return String(value);
}
