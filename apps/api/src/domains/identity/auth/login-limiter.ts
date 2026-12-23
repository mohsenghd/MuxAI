// Per-IP and per-email login attempt limiting. Both counters are checked and incremented by one
// Lua script, so parallel attempts cannot overshoot. Redis failure fails closed.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppError } from '@muxai/contracts';
import { REDIS } from '../../../common/tokens.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';

export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_MAX_PER_EMAIL = 10;
export const LOGIN_MAX_PER_IP = 50;

// KEYS: ip counter, email counter. ARGV: ip limit, email limit, window ms.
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

// A successful login clears the account's failures and gives back only its own IP attempt, so
// an attacker with one valid account cannot reset the IP counter.
const SUCCEED = `
redis.call('DEL', KEYS[2])
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then redis.call('DECR', KEYS[1]) end
return 1
`;

@Injectable()
export class LoginLimiter {
  private readonly logger = new Logger('LoginLimiter');

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Count one attempt. Throws TOO_MANY_ATTEMPTS when either limit is reached. */
  async consume(ip: string, email: string): Promise<void> {
    let waitMs: number;
    try {
      waitMs = Number(
        await this.redis.eval(CONSUME, 2, ...this.keys(ip, email), LOGIN_MAX_PER_IP, LOGIN_MAX_PER_EMAIL, LOGIN_WINDOW_MS),
      );
    } catch (error) {
      this.logger.error(`login limiter unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Sign-in is temporarily unavailable');
    }
    if (waitMs > 0) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts', {
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      });
    }
  }

  async succeed(ip: string, email: string): Promise<void> {
    try {
      await this.redis.eval(SUCCEED, 2, ...this.keys(ip, email));
    } catch {
      // The counters expire on their own; a correct password must not fail here.
      this.logger.warn('login limiter could not be reset');
    }
  }

  private keys(ip: string, email: string): [string, string] {
    return [`auth:login:ip:${ip}`, `auth:login:email:${sha256Hex(email)}`];
  }
}
