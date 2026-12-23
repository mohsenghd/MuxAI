// Development mailbox: exists in demo mode only and answers 404 in live mode.
import { Controller, Get, Query } from '@nestjs/common';
import { AppError, pageQuerySchema, type ApiPage, type DevMailDto, type PageQuery, type Principal } from '@muxai/contracts';
import { asSession, CurrentPrincipal, NO_WORKSPACE_ID, WorkspaceOptional } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OneTimeLinks } from '../auth/one-time-links.ts';

@Controller('api/dev/mailbox')
export class DevMailboxController {
  constructor(private readonly links: OneTimeLinks) {}

  @WorkspaceOptional()
  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<DevMailDto>> {
    if (!this.links.mailboxEnabled) throw AppError.notFound();
    const { isPlatformOperator, role, workspaceId, userId } = asSession(principal);
    if (isPlatformOperator) return this.links.listMail(null, query);
    if (role !== 'ADMIN' || workspaceId === NO_WORKSPACE_ID) throw AppError.forbidden();
    return this.links.listMail({ workspaceId, triggeredByUserId: userId }, query);
  }
}
