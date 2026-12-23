import { Injectable } from '@nestjs/common';
import type { Principal, RateLimitDecision, RateLimitPort } from '@muxai/contracts';

/**
 * No rate-limit rules can be configured yet, so every request is allowed. The window engine
 * (atomic Redis Lua, failing closed) replaces this body in Wave 2; callers already go through it.
 */
@Injectable()
export class RateLimitService implements RateLimitPort {
  async check(
    _principal: Principal,
    _modelId: string,
    _cost: { requests: number; tokens: number },
  ): Promise<RateLimitDecision> {
    return { allowed: true };
  }
}
