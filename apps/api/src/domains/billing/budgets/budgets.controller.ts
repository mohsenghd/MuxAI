import { Body, Controller, Delete, Get, Param, Put } from '@nestjs/common';
import {
  parseNanoUsd,
  setBudgetRequestSchema,
  type Principal,
  type SetBudgetRequest,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireAdmin } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { BudgetsService } from './budgets.service.ts';

const parse = (body: SetBudgetRequest) => ({
  limit: parseNanoUsd(body.limit),
  period: body.period,
});

@Controller('api/billing/budgets')
export class BudgetsController {
  constructor(private readonly budgets: BudgetsService) {}

  @Get('me')
  async own(@CurrentPrincipal() principal: Principal) {
    return { data: await this.budgets.own(asSession(principal)) };
  }

  @RequireAdmin()
  @Get()
  async list(@CurrentPrincipal() principal: Principal) {
    return { data: await this.budgets.list(asSession(principal)) };
  }

  @RequireAdmin()
  @Put('workspace')
  async setWorkspace(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(setBudgetRequestSchema)) body: SetBudgetRequest,
  ) {
    return {
      data: await this.budgets.set(asSession(principal), { scope: 'WORKSPACE' }, parse(body)),
    };
  }

  @RequireAdmin()
  @Delete('workspace')
  async removeWorkspace(@CurrentPrincipal() principal: Principal) {
    return { data: await this.budgets.remove(asSession(principal), { scope: 'WORKSPACE' }) };
  }

  @RequireAdmin()
  @Put('members/:userId')
  async setMember(
    @CurrentPrincipal() principal: Principal,
    @Param('userId') userId: string,
    @Body(new ZodPipe(setBudgetRequestSchema)) body: SetBudgetRequest,
  ) {
    return {
      data: await this.budgets.set(asSession(principal), { scope: 'MEMBER', userId }, parse(body)),
    };
  }

  @RequireAdmin()
  @Delete('members/:userId')
  async removeMember(@CurrentPrincipal() principal: Principal, @Param('userId') userId: string) {
    return { data: await this.budgets.remove(asSession(principal), { scope: 'MEMBER', userId }) };
  }
}
