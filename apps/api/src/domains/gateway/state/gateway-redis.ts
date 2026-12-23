import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../../../common/tokens.ts';

const TIMEOUT_MS = 1_000;
/** After a failure, calls fail at once for this long instead of each waiting for a timeout. */
const RETRY_AFTER_MS = 2_000;

export class RedisUnavailableError extends Error {}

/** Runs Lua scripts with a deadline. Key prefixes come from the shared client. */
@Injectable()
export class GatewayRedis {
  private readonly logger = new Logger('GatewayRedis');
  private downUntil = 0;

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  get available(): boolean {
    return performance.now() >= this.downUntil;
  }

  async run(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    if (!this.available) throw new RedisUnavailableError('Redis is unavailable');
    let timer: NodeJS.Timeout | undefined;
    try {
      const call = this.redis.eval(script, keys.length, ...keys, ...args);
      call.catch(() => undefined); // it may still fail after the deadline has won the race
      return await Promise.race([
        call,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      this.downUntil = performance.now() + RETRY_AFTER_MS;
      this.logger.error(
        `Redis call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      throw new RedisUnavailableError('Redis is unavailable');
    } finally {
      clearTimeout(timer);
    }
  }
}
