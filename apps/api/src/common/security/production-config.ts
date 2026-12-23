// Boot check for NODE_ENV=production. Problems name the variable, never its value.
import type { Env } from '@muxai/config';

const PLACEHOLDER = /change.?me|example|placeholder|password|passwd|secret|default|insecure|dummy|test|dev.?key/i;
const WEAK_DB_PASSWORDS = new Set(['', 'muxai', 'postgres', 'admin', 'root']);
/** Narrower than PLACEHOLDER: a provider's random key may contain such a word by chance. */
const PLACEHOLDER_LOGIN = /change.?me|placeholder|your.?password|^(password|secret|test)$/i;
const KEY_BYTES = 32;

/** True when the text is one short unit repeated, e.g. "abcabcabc" or "0000". */
function isRepetition(value: string): boolean {
  return value.length > 1 && (value + value).indexOf(value, 1) < value.length;
}

/** 32 random bytes in hex practically always use at least 12 of the 16 digits. */
function isWeakPepper(value: string): boolean {
  return value.length < 32 || new Set(value).size < 10 || PLACEHOLDER.test(value) || isRepetition(value);
}

function isWeakKey(base64: string): boolean {
  const bytes = Buffer.from(base64, 'base64');
  // Text typed by a person decodes to few distinct bytes or to printable characters only.
  const printable = bytes.every((b) => b >= 0x20 && b < 0x7f);
  return bytes.length !== KEY_BYTES || new Set(bytes).size < 16 || printable || isRepetition(bytes.toString('latin1'));
}

export function isLoopbackUrl(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\.|^\[::1\]$/.test(hostname);
}

export function productionProblems(env: Env): string[] {
  const problems: string[] = [];
  if (isWeakPepper(env.API_KEY_PEPPER)) {
    problems.push('API_KEY_PEPPER is weak or a placeholder; use 64 random hex characters');
  }
  if (isWeakKey(env.CREDENTIALS_ENCRYPTION_KEY)) {
    problems.push('CREDENTIALS_ENCRYPTION_KEY is weak; use 32 random bytes in base64');
  }
  if (env.API_KEY_PEPPER === env.CREDENTIALS_ENCRYPTION_KEY) {
    problems.push('API_KEY_PEPPER and CREDENTIALS_ENCRYPTION_KEY must differ');
  }
  let databasePassword: string | null = null;
  try {
    databasePassword = decodeURIComponent(new URL(env.DATABASE_URL).password);
  } catch {
    problems.push('DATABASE_URL is not a valid URL');
  }
  if (databasePassword !== null && (WEAK_DB_PASSWORDS.has(databasePassword) || PLACEHOLDER.test(databasePassword))) {
    problems.push('DATABASE_URL has no password, or a weak or placeholder one');
  }
  // An smtp:// URL needs no check here: the driver refuses to log in without STARTTLS.
  if (env.MAIL_DRIVER === 'smtp') {
    try {
      const password = decodeURIComponent(new URL(env.SMTP_URL ?? '').password);
      if (PLACEHOLDER_LOGIN.test(password)) problems.push('SMTP_URL has a placeholder password');
    } catch {
      problems.push('SMTP_URL is not a valid URL');
    }
  }
  for (const name of ['WEB_ORIGIN', 'API_PUBLIC_URL'] as const) {
    // Plain http stays possible on this machine only, e.g. the local compose stack.
    if (new URL(env[name]).protocol !== 'https:' && !isLoopbackUrl(env[name])) problems.push(`${name} must use https`);
  }
  return problems;
}

/** Returns `env` unchanged, or throws when a production process must not start with it. */
export function assertProductionConfig(env: Env): Env {
  if (env.NODE_ENV !== 'production') return env;
  const problems = productionProblems(env);
  if (problems.length > 0) throw new Error(`Refusing to start in production: ${problems.join('; ')}`);
  return env;
}
