import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { GatewayRedis } from './gateway-redis.ts';

const KEY = 'gw:config-version';
const CHECK_EVERY_MS = 1_000;

/**
 * Tells every process that limits or routing weights were edited. The value is random, so a
 * restarted Redis cannot repeat an old one. Without Redis the caches still expire by age.
 */
@Injectable()
export class ConfigVersionService {
  private version = '';
  private checkedAt = -Infinity;
  private checking: Promise<void> | null = null;

  constructor(private readonly redis: GatewayRedis) {}

  /** Read this before loading what is cached under it. */
  async current(): Promise<string> {
    if (performance.now() - this.checkedAt >= CHECK_EVERY_MS) {
      this.checking ??= this.check().finally(() => (this.checking = null));
      await this.checking;
    }
    return this.version;
  }

  /** After the edit is committed. */
  async changed(): Promise<void> {
    this.version = randomUUID();
    this.checkedAt = performance.now();
    await this.redis
      .run("return redis.call('SET', KEYS[1], ARGV[1])", [KEY], [this.version])
      .catch(() => undefined);
  }

  private async check(): Promise<void> {
    try {
      const value = await this.redis.run("return redis.call('GET', KEYS[1])", [KEY], []);
      if (typeof value === 'string') this.version = value;
    } catch {
      // The age limit of the caches applies.
    }
    this.checkedAt = performance.now();
  }
}
