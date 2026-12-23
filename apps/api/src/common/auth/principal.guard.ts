// Global guard: resolves the Principal once per request and enforces the route's AccessRule.
// Owner: ORION (scaffolded by ASTRA). Default for unannotated routes: any active session.
import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { AppError, GatewayError } from '@muxai/contracts';
import {
  ACCESS_KEY,
  NO_WORKSPACE_ID,
  SECOND_FACTOR_KEY,
  type AccessRule,
  type RequestWithPrincipal,
  type SecondFactorRule,
} from './decorators.ts';
import { PrincipalResolver } from './principal-resolver.ts';

@Injectable()
export class PrincipalGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly resolver: PrincipalResolver,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]) ?? { kind: 'session' };
    if (rule.kind === 'public') return true;

    const request = context.switchToHttp().getRequest<FastifyRequest & RequestWithPrincipal>();

    if (rule.kind === 'api_key') {
      const principal = await this.resolver.resolveApiKey(request);
      if (!principal) throw new GatewayError('invalid_api_key', 'Missing, invalid, revoked or expired API key.');
      request.principal = principal;
      return true;
    }

    const principal = await this.resolver.resolveSession(request);
    if (!principal) throw AppError.unauthenticated();
    if (rule.operator && !principal.isPlatformOperator) throw AppError.forbidden();
    if (principal.workspaceId === NO_WORKSPACE_ID && !rule.operator && !rule.workspaceOptional) {
      throw new AppError(403, 'NO_ACTIVE_WORKSPACE', 'No active workspace');
    }
    if (rule.role === 'ADMIN' && principal.role !== 'ADMIN') throw AppError.forbidden();
    if (rule.reseller && !principal.workspaceIsReseller) throw AppError.forbidden();
    const needsFactor = this.reflector.getAllAndOverride<SecondFactorRule | undefined>(SECOND_FACTOR_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (needsFactor?.(request.body)) {
      if (await this.resolver.mustEnrolSecondFactor(principal)) {
        throw new AppError(
          403,
          'SECOND_FACTOR_ENROLMENT_REQUIRED',
          'Turn on two-step sign-in before this action',
        );
      }
      if (!(await this.resolver.hasProvenSecondFactor(principal))) {
        throw new AppError(403, 'SECOND_FACTOR_STEP_UP', 'Confirm the second factor for this action');
      }
    }
    request.principal = principal;
    return true;
  }
}
