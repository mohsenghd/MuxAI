import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  type AccessRequestDto,
  type AccessRequestsQuery,
  type ApiPage,
  type Clock,
  type CreateAccessRequest,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { AccessRequest } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { AttemptLimiter } from '../auth/attempt-limiter.ts';
import type { ClientInfo } from '../auth/client-info.ts';

function toDto(row: AccessRequest): AccessRequestDto {
  return {
    id: row.id,
    company: row.company,
    name: row.name,
    email: row.email,
    message: row.message,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    handledAt: row.handledAt?.toISOString() ?? null,
  };
}

@Injectable()
export class AccessRequestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly limiter: AttemptLimiter,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async submit(input: CreateAccessRequest, client: ClientInfo): Promise<void> {
    await this.limiter.consume('access_request', client.ip, input.email);
    await this.prisma.client.accessRequest.create({ data: { ...input, createdAt: this.clock.now() } });
  }

  async list(query: AccessRequestsQuery): Promise<ApiPage<AccessRequestDto>> {
    const rows = await this.prisma.client.accessRequest.findMany({
      where: { ...(query.status ? { status: query.status } : {}), ...afterCursor('createdAt', query.cursor) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (r) => r.createdAt, toDto);
  }

  /** Idempotent. */
  async handle(principal: SessionPrincipal, id: string): Promise<AccessRequestDto> {
    return this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.accessRequest.updateMany({
        where: { id, status: 'NEW' },
        data: { status: 'HANDLED', handledAt: this.clock.now(), handledByUserId: principal.userId },
      });
      const row = await tx.accessRequest.findUnique({ where: { id } });
      if (!row) throw AppError.notFound('Access request not found');
      if (count > 0) {
        await this.audit.recordIn(tx, {
          principal,
          workspaceId: null,
          action: 'access_request.handled',
          targetType: 'access_request',
          targetId: id,
        });
      }
      return toDto(row);
    });
  }
}
