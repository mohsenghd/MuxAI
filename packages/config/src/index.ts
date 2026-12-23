// @muxai/config — environment schema. Owner: ASTRA.
// Server code reads configuration only through loadEnv(); nothing reads process.env directly.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65535);

export const envSchema = z
  .object({
    MUXAI_MODE: z.enum(['demo', 'live']).default('demo'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: port.default(4000),
    WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
    API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    /** Prefix for every Redis key (engineers' test runs use "<name>:"). */
    REDIS_KEY_PREFIX: z.string().default('muxai:'),
    /** HMAC pepper for API key verifiers. */
    API_KEY_PEPPER: z.string().min(32),
    /** Verify-only peppers kept during rotation: comma-separated, at least 32 characters each. */
    API_KEY_PEPPER_PREVIOUS: z.string().optional(),
    /** Base64 of 32 random bytes; AES-256-GCM key for provider credentials. */
    CREDENTIALS_ENCRYPTION_KEY: z.string().min(40),
    /** Decrypt-only keys kept during rotation: comma-separated base64, 32 bytes each. */
    CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
    STORAGE_DIR: z.string().default('./storage'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    SESSION_IDLE_MINUTES: z.coerce
      .number()
      .int()
      .positive()
      .default(60 * 24),
    SESSION_ABSOLUTE_HOURS: z.coerce
      .number()
      .int()
      .positive()
      .default(24 * 14),
    /**
     * Whether a platform operator must have a second factor for the guarded operator actions
     * (agreement, payment and capacity approvals and the like). Unset: required in live mode,
     * optional in demo mode. Read it through `operatorSecondFactorRequired`.
     */
    OPERATOR_SECOND_FACTOR: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.enum(['required', 'optional']).optional(),
    ),
    /** Queue driver. "pg" (pg-boss on PostgreSQL) is the local default; "bullmq" needs real Redis. */
    QUEUE_DRIVER: z.enum(['pg', 'bullmq']).default('pg'),
    /** Outgoing mail. "none": links are handed to the inviter or operator (and the demo mailbox). */
    /**
     * Number of reverse proxies in front of the API that are trusted to set X-Forwarded-For.
     * 0 = none: the client address is the socket address. Behind a proxy with 0, every client
     * shares the proxy's address in sign-in limits and in the audit log.
     */
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    MAIL_DRIVER: z.enum(['none', 'smtp']).default('none'),
    /** smtp://user:password@host:587 or smtps://user:password@host:465. Required for MAIL_DRIVER=smtp. */
    SMTP_URL: z.string().optional(),
    /** Sender address, for example "MuxAI <no-reply@example.com>". Required for MAIL_DRIVER=smtp. */
    MAIL_FROM: z.string().optional(),
    /**
     * The local synthetic subscription supplier (tests and demo mode only). Loopback only. It is
     * never started, registered or contacted when MUXAI_MODE=live.
     */
    SYNTHETIC_SUPPLIER_URL: z.string().url().default('http://127.0.0.1:4500'),
    /** Token of the synthetic supplier's control plane. Never sent through MuxAI's request path. */
    SYNTHETIC_SUPPLIER_CONTROL_TOKEN: z.string().min(16).default('synthetic-control-local-only'),
    /** How often the supplier-capacity sweeper looks for expired holds. */
    SUPPLY_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
    /** Routing decisions older than this are removed, unless an unresolved incident names them. */
    ROUTING_DECISION_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  })
  .superRefine((env, ctx) => {
    if (env.MAIL_DRIVER !== 'smtp') return;
    for (const key of ['SMTP_URL', 'MAIL_FROM'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required when MAIL_DRIVER=smtp' });
    }
    if (env.SMTP_URL && !/^smtps?:\/\//.test(env.SMTP_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_URL'],
        message: 'must start with smtp:// or smtps://',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** True when a platform operator without a second factor is refused on the guarded actions. */
export function operatorSecondFactorRequired(
  env: Pick<Env, 'OPERATOR_SECOND_FACTOR' | 'MUXAI_MODE'>,
): boolean {
  return env.OPERATOR_SECOND_FACTOR
    ? env.OPERATOR_SECOND_FACTOR === 'required'
    : env.MUXAI_MODE === 'live';
}

/** Walk up from `start` to the repository root (the directory containing pnpm-workspace.yaml). */
export function findRepoRoot(start: string = process.cwd()): string {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

/** Load `<repo root>/.env` into process.env without overriding variables that are already set. */
export function loadDotEnv(root: string = findRepoRoot()): void {
  const file = path.join(root, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

let cached: Env | undefined;

/** Parse and cache the environment. Throws a readable error listing every invalid key. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cached && source === process.env) return cached;
  if (source === process.env) loadDotEnv();
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${problems}`);
  }
  if (source === process.env) cached = parsed.data;
  return parsed.data;
}

/** Test helper: forget the cached environment. */
export function resetEnvCache(): void {
  cached = undefined;
}
