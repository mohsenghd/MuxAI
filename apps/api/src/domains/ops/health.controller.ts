import { Controller, Get, HttpCode, Inject, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import type { Env } from '@muxai/config';
import { formatNanoUsd, type Health, type Meta } from '@muxai/contracts';
import { Public } from '../../common/auth/decorators.ts';
import { PrismaService } from '../../common/prisma.service.ts';
import { ENV, REDIS } from '../../common/tokens.ts';

export const API_VERSION = '0.1.0';

@Public()
@Controller()
export class HealthController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly prisma: PrismaService,
  ) {}

  @Get('health/live')
  @HttpCode(200)
  live(): Health {
    return { status: 'ok' };
  }

  @Get('health/ready')
  async ready(@Res({ passthrough: true }) reply: FastifyReply): Promise<Health> {
    const checks: NonNullable<Health['checks']> = {};
    try {
      await this.prisma.client.$queryRaw`SELECT 1`;
      checks.database = { ok: true };
    } catch {
      checks.database = { ok: false, detail: 'database unreachable' };
    }
    try {
      checks.redis = { ok: (await this.redis.ping()) === 'PONG' };
    } catch {
      checks.redis = { ok: false, detail: 'redis unreachable' };
    }
    const ok = Object.values(checks).every((c) => c.ok);
    if (!ok) reply.status(503);
    return { status: ok ? 'ok' : 'down', checks };
  }

  @Get('api/meta')
  meta(): { data: Meta & { zero: string } } {
    // `zero` proves the shared money formatter is importable at runtime (gate G1).
    return {
      data: { mode: this.env.MUXAI_MODE, version: API_VERSION, mail: this.env.MAIL_DRIVER, zero: formatNanoUsd(0n) },
    };
  }
}
