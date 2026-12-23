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
import type { Notification, Prisma } from '@muxai/database';
import { asSession, CurrentPrincipal, NO_WORKSPACE_ID, WorkspaceOptional } from '../../../common/auth/decorators.ts';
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

/**
 * Every query is scoped to the signed-in user: their rows in the active workspace and, for an
 * operator, their platform rows. Combine it through `AND`: it carries an `OR`, and so does a cursor.
 */
function own(principal: Principal): Prisma.NotificationWhereInput {
  const { workspaceId, userId, isPlatformOperator } = asSession(principal);
  const sources: Prisma.NotificationWhereInput[] = [];
  if (workspaceId !== NO_WORKSPACE_ID) sources.push({ workspaceId });
  if (isPlatformOperator) sources.push({ workspaceId: null });
  if (sources.length === 0) throw new AppError(403, 'NO_ACTIVE_WORKSPACE', 'No active workspace');
  return { userId, OR: sources };
}

/** Reachable without a workspace for operators only; `own` refuses everybody else. */
@WorkspaceOptional()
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
        AND: [own(principal), afterCursor('createdAt', query.cursor)],
        ...(query.unread === 'true' ? { readAt: null } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (r) => r.createdAt, toDto);
  }

  @Get('unread-count')
  async unreadCount(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ count: number }>> {
    const count = await this.prisma.client.notification.count({ where: { AND: [own(principal)], readAt: null } });
    return { data: { count } };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentPrincipal() principal: Principal): Promise<ApiData<{ updated: number }>> {
    const { count } = await this.prisma.client.notification.updateMany({
      where: { AND: [own(principal)], readAt: null },
      data: { readAt: this.clock.now() },
    });
    return { data: { updated: count } };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentPrincipal() principal: Principal, @Param('id') id: string): Promise<ApiData<NotificationDto>> {
    const scope: Prisma.NotificationWhereInput = { AND: [own(principal)], id };
    await this.prisma.client.notification.updateMany({
      where: { ...scope, readAt: null },
      data: { readAt: this.clock.now() },
    });
    const row = await this.prisma.client.notification.findFirst({ where: scope });
    if (!row) throw AppError.notFound('Notification not found');
    return { data: toDto(row) };
  }
}
