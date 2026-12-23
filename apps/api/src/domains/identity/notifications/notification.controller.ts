import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  notificationsQuerySchema,
  type ApiData,
  type ApiPage,
  type Clock,
  type NotificationDto,
  type NotificationsQuery,
  type Principal,
} from '@muxai/contracts';
import type { Notification } from '@muxai/database';
import { asSession, CurrentPrincipal } from '../../../common/auth/decorators.ts';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

function toDto(row: Notification): NotificationDto {
  return {
    id: row.id,
    kind: row.kind,
    params: row.params as NotificationDto['params'],
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

/** Every query is scoped to the signed-in user in the active workspace. */
function own(principal: Principal): { workspaceId: string; userId: string } {
  const { workspaceId, userId } = asSession(principal);
  return { workspaceId, userId };
}

@Controller('api/notifications')
export class NotificationController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(notificationsQuerySchema)) query: NotificationsQuery,
  ): Promise<ApiPage<NotificationDto>> {
    const rows = await this.prisma.client.notification.findMany({
      where: {
        ...own(principal),
        ...(query.unread === 'true' ? { readAt: null } : {}),
        ...afterCursor('createdAt', query.cursor),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (r) => r.createdAt, toDto);
  }

  @Get('unread-count')
  async unreadCount(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ count: number }>> {
    const count = await this.prisma.client.notification.count({ where: { ...own(principal), readAt: null } });
    return { data: { count } };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ updated: number }>> {
    const { count } = await this.prisma.client.notification.updateMany({
      where: { ...own(principal), readAt: null },
      data: { readAt: this.clock.now() },
    });
    return { data: { updated: count } };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<NotificationDto>> {
    const scope = { ...own(principal), id };
    await this.prisma.client.notification.updateMany({
      where: { ...scope, readAt: null },
      data: { readAt: this.clock.now() },
    });
    const row = await this.prisma.client.notification.findFirst({ where: scope });
    if (!row) throw AppError.notFound('Notification not found');
    return { data: toDto(row) };
  }
}
