import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock, type NotificationInput, type NotificationPort } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { toSafeJson } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

@Injectable()
export class NotificationService implements NotificationPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * One row per recipient. Recipients are always active members of the workspace: a user ID
   * from elsewhere is ignored. The unique (workspace, user, dedupeKey) index drops repeats.
   */
  async notify(input: NotificationInput): Promise<void> {
    const recipients = await this.prisma.client.membership.findMany({
      where: {
        workspaceId: input.workspaceId,
        status: 'ACTIVE',
        ...(input.userId === null ? { role: 'ADMIN' } : { userId: input.userId }),
      },
      select: { userId: true },
    });
    if (recipients.length === 0) return;
    const createdAt = this.clock.now();
    await this.prisma.client.notification.createMany({
      data: recipients.map(({ userId }) => ({
        workspaceId: input.workspaceId,
        userId,
        kind: input.kind,
        params: toSafeJson(input.params ?? {}) as Prisma.InputJsonObject,
        dedupeKey: input.dedupeKey ?? null,
        createdAt,
      })),
      skipDuplicates: true,
    });
  }
}
