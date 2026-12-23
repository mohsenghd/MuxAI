// Attempt limiting for unauthenticated and password-checking endpoints. All counters of one
// attempt are checked and incremented by one Lua script, so parallel attempts cannot overshoot.
// A Redis failure fails closed.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppError } from '@muxai/contracts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { REDIS } from '../../../common/tokens.ts';

interface Policy {
  windowMs: number;
  perIp: number;
  /** Per email, user or token, depending on the endpoint. */
  perSubject: number;
}

const MINUTE = 60_000;
export const ATTEMPT_POLICIES = {
  login: { windowMs: 15 * MINUTE, perIp: 50, perSubject: 10 },
  password_change: { windowMs: 15 * MINUTE, perIp: 50, perSubject: 10 },
  password_reset_request: { windowMs: 60 * MINUTE, perIp: 20, perSubject: 5 },
  password_reset_confirm: { windowMs: 15 * MINUTE, perIp: 20, perSubject: 10 },
  invitation: { windowMs: 15 * MINUTE, perIp: 60, perSubject: 30 },
  access_request: { windowMs: 60 * MINUTE, perIp: 10, perSubject: 5 },
} satisfies Record<string, Policy>;
export type AttemptKind = keyof typeof ATTEMPT_POLICIES;

// KEYS: ip counter, subject counter. ARGV: ip limit, subject limit, window ms.
// Returns 0 when allowed, otherwise the milliseconds until the blocking window ends.
const CONSUME = `
local wait = 0
for i = 1, 2 do
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  if count >= tonumber(ARGV[i]) then
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl < 1 then ttl = 1 end
    if ttl > wait then wait = ttl end
  end
end
if wait > 0 then return wait end
for i = 1, 2 do
  if redis.call('INCR', KEYS[i]) == 1 then
    redis.call('PEXPIRE', KEYS[i], ARGV[3])
  end
end
return 0
`;

// A success clears the subject's failures and gives back only its own IP attempt, so an attacker
// with one valid account cannot reset the IP counter.
const SUCCEED = `
redis.call('DEL', KEYS[2])
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then redis.call('DECR', KEYS[1]) end
return 1
`;

@Injectable()
export class AttemptLimiter {
  private readonly logger = new Logger('AttemptLimiter');

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Count one attempt. Throws TOO_MANY_ATTEMPTS when either limit is reached. */
  async consume(kind: AttemptKind, ip: string, subject: string): Promise<void> {
    const { perIp, perSubject, windowMs } = ATTEMPT_POLICIES[kind];
    let waitMs: number;
    try {
      waitMs = Number(await this.redis.eval(CONSUME, 2, ...this.keys(kind, ip, subject), perIp, perSubject, windowMs));
    } catch (error) {
      this.logger.error(`attempt limiter unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Temporarily unavailable, try again later');
    }
    if (waitMs > 0) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts', {
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      });
    }
  }

  async succeed(kind: AttemptKind, ip: string, subject: string): Promise<void> {
    try {
      await this.redis.eval(SUCCEED, 2, ...this.keys(kind, ip, subject));
    } catch {
      // The counters expire on their own; a correct password must not fail here.
      this.logger.warn('attempt limiter could not be reset');
    }
  }

  private keys(kind: AttemptKind, ip: string, subject: string): [string, string] {
    return [`auth:${kind}:ip:${ip}`, `auth:${kind}:subject:${sha256Hex(subject)}`];
  }
}
