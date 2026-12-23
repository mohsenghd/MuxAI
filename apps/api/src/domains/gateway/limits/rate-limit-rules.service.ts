import { Inject, Injectable } from '@nestjs/common';
import { AppError, DIRECTORY_PORT } from '@muxai/contracts';
import type {
  CreateRateLimitRule,
  DirectoryPort,
  Principal,
  RateLimitRuleDto,
  RateLimitRuleScope,
  RateLimitWindow,
  UpdateRateLimitRule,
} from '@muxai/contracts';
import type { GatewayLimitScope, GatewayRateLimitRule } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditedChanges } from '../admin/audited-changes.service.ts';
import { defined, uniqueOr } from '../admin/support.ts';
import { RateLimitService } from './rate-limit.service.ts';

const SCOPES: Record<RateLimitRuleScope, GatewayLimitScope> = {
  workspace: 'WORKSPACE',
  member: 'MEMBER',
  api_key: 'API_KEY',
  model: 'MODEL',
};

/**
 * Who edits: a workspace admin changes only rules of the own workspace; the operator changes
 * platform rules and any workspace rule.
 */
export type RuleEditor = { workspaceId: string } | 'operator';

@Injectable()
export class RateLimitRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
    private readonly limits: RateLimitService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
  ) {}

  /** Rules that apply to one workspace. */
  async listForWorkspace(workspaceId: string): Promise<RateLimitRuleDto[]> {
    const rows = await this.prisma.client.gatewayRateLimitRule.findMany({
      where: { OR: [{ workspaceId }, { workspaceId: null }] },
      orderBy: [{ platform: 'desc' }, { createdAt: 'asc' }],
    });
    return this.toDtos(rows, (rule) => !rule.platform);
  }

  async listAll(workspaceId: string | undefined): Promise<RateLimitRuleDto[]> {
    const rows = await this.prisma.client.gatewayRateLimitRule.findMany({
      where: workspaceId === undefined ? {} : { OR: [{ workspaceId }, { workspaceId: null }] },
      orderBy: { createdAt: 'asc' },
    });
    return this.toDtos(rows, () => true);
  }

  async create(
    principal: Principal,
    editor: RuleEditor,
    workspaceId: string | null,
    input: CreateRateLimitRule,
  ): Promise<RateLimitRuleDto> {
    await this.assertTarget(workspaceId, input);
    const rule = await uniqueOr(
      'LIMIT_EXISTS',
      'A limit for this subject and window exists; edit it instead.',
      () =>
        this.changes.run(principal, async (tx, note) => {
          const created = await tx.gatewayRateLimitRule.create({
            data: {
              workspaceId,
              scope: SCOPES[input.scope],
              targetId: input.targetId,
              window: input.window,
              maxRequests: input.maxRequests,
              maxTokens: input.maxTokens,
              enabled: input.enabled,
              platform: editor === 'operator',
              createdByUserId: principal.kind === 'session' ? principal.userId : null,
            },
          });
          await note({
            workspaceId: workspaceId,
            action: 'rate_limit.created',
            targetType: 'rate_limit',
            targetId: created.id,
            metadata: { ...input },
          });
          return created;
        }),
    );
    await this.limits.rulesChanged();
    return this.toDto(rule);
  }

  async update(
    principal: Principal,
    editor: RuleEditor,
    id: string,
    input: UpdateRateLimitRule,
  ): Promise<RateLimitRuleDto> {
    const rule = await this.changes.run(principal, async (tx, note) => {
      await tx.$queryRaw`SELECT id FROM gateway_rate_limit_rules WHERE id = ${id} FOR UPDATE`;
      const current = editable(await tx.gatewayRateLimitRule.findUnique({ where: { id } }), editor);
      const next = {
        maxRequests: current.maxRequests,
        maxTokens: current.maxTokens,
        ...defined(input),
      };
      if (next.maxRequests === null && next.maxTokens === null) {
        throw AppError.badRequest(
          'VALIDATION_ERROR',
          'Set maxRequests or maxTokens, or delete the limit.',
        );
      }
      const updated = await tx.gatewayRateLimitRule.update({ where: { id }, data: defined(input) });
      await note({
        workspaceId: current.workspaceId,
        action: 'rate_limit.updated',
        targetType: 'rate_limit',
        targetId: id,
        metadata: {
          changes: input,
        },
      });
      return updated;
    });
    await this.limits.rulesChanged();
    return this.toDto(rule);
  }

  async remove(principal: Principal, editor: RuleEditor, id: string): Promise<void> {
    await this.changes.run(principal, async (tx, note) => {
      const current = editable(await tx.gatewayRateLimitRule.findUnique({ where: { id } }), editor);
      await tx.gatewayRateLimitRule.deleteMany({ where: { id } });
      await note({
        workspaceId: current.workspaceId,
        action: 'rate_limit.deleted',
        targetType: 'rate_limit',
        targetId: id,
        metadata: {
          scope: current.scope,
          targetId: current.targetId,
          window: current.window,
        },
      });
    });
    await this.limits.rulesChanged();
  }

  /** A mistyped target would be a limit that silently never applies. */
  private async assertTarget(
    workspaceId: string | null,
    input: CreateRateLimitRule,
  ): Promise<void> {
    if (workspaceId !== null && !(await this.directory.getWorkspace(workspaceId))) {
      throw AppError.notFound('Workspace not found');
    }
    const { targetId } = input;
    if (targetId === null) return;
    let known = false;
    if (input.scope === 'model') {
      known = (await this.prisma.client.aiModel.count({ where: { id: targetId } })) > 0;
    } else if (workspaceId !== null && input.scope === 'member') {
      known = (await this.directory.listMembers(workspaceId)).some(
        (member) => member.id === targetId,
      );
    } else if (workspaceId !== null && input.scope === 'api_key') {
      known = (await this.directory.getApiKeyNames(workspaceId, [targetId])).has(targetId);
    }
    if (!known)
      throw AppError.badRequest(
        'UNKNOWN_LIMIT_TARGET',
        'The target of this limit does not exist here.',
      );
  }

  private async toDto(rule: GatewayRateLimitRule): Promise<RateLimitRuleDto> {
    const [dto] = await this.toDtos([rule], () => true);
    if (!dto) throw new Error('unreachable');
    return dto;
  }

  private async toDtos(
    rules: GatewayRateLimitRule[],
    isEditable: (rule: GatewayRateLimitRule) => boolean,
  ): Promise<RateLimitRuleDto[]> {
    const targets = (scope: GatewayLimitScope): GatewayRateLimitRule[] =>
      rules.filter((rule) => rule.scope === scope && rule.targetId !== null);
    const names = new Map<string, string>();
    const users = targets('MEMBER').map((rule) => rule.targetId as string);
    if (users.length > 0)
      for (const user of await this.directory.getUsers(users)) names.set(user.id, user.name);
    const keys = targets('API_KEY');
    for (const workspaceId of new Set(keys.flatMap((rule) => rule.workspaceId ?? []))) {
      const ids = keys
        .filter((rule) => rule.workspaceId === workspaceId)
        .map((rule) => rule.targetId as string);
      for (const [id, name] of await this.directory.getApiKeyNames(workspaceId, ids))
        names.set(id, name);
    }
    const modelIds = targets('MODEL').map((rule) => rule.targetId as string);
    if (modelIds.length > 0) {
      const models = await this.prisma.client.aiModel.findMany({ where: { id: { in: modelIds } } });
      for (const model of models) names.set(model.id, model.displayName);
    }
    return rules.map((rule) => ({
      id: rule.id,
      workspaceId: rule.workspaceId,
      scope: rule.scope.toLowerCase() as RateLimitRuleScope,
      targetId: rule.targetId,
      targetName: rule.targetId === null ? null : (names.get(rule.targetId) ?? null),
      window: rule.window as RateLimitWindow,
      maxRequests: rule.maxRequests === null ? null : Number(rule.maxRequests),
      maxTokens: rule.maxTokens === null ? null : Number(rule.maxTokens),
      enabled: rule.enabled,
      editable: isEditable(rule),
      updatedAt: rule.updatedAt.toISOString(),
    }));
  }
}

/** Foreign rules do not exist for a workspace admin; platform rules are visible but fixed. */
function editable(rule: GatewayRateLimitRule | null, editor: RuleEditor): GatewayRateLimitRule {
  if (!rule) throw AppError.notFound('Limit not found');
  if (editor === 'operator') return rule;
  if (rule.workspaceId !== null && rule.workspaceId !== editor.workspaceId)
    throw AppError.notFound('Limit not found');
  if (rule.platform) throw AppError.forbidden('This limit is set by the platform operator');
  return rule;
}
