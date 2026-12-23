import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  EVENT_BUS,
  formatNanoUsd,
  parseNanoUsd,
  type ApiKeyDto,
  type Clock,
  type CreateApiKeyRequest,
  type CreatedApiKeyDto,
  type EventBus,
  type NanoUsd,
  type SessionPrincipal,
  type UpdateApiKeyRequest,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { fromAllowedModels, toAllowedModels } from '../model-access.ts';
import { ApiKeyVerifier } from './api-key-verifier.ts';

const MAX_BIGINT_COLUMN = 9_223_372_036_854_775_807n;

/** Everything a response needs; key ID and verifier are never selected. */
const DTO_FIELDS = {
  id: true,
  name: true,
  displayPrefix: true,
  status: true,
  createdAt: true,
  createdByUserId: true,
  ownerUserId: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  rotatedAt: true,
  spendingLimitNano: true,
  modelsRestricted: true,
  allowedModels: true,
} satisfies Prisma.ApiKeySelect;
type ApiKeyRow = Prisma.ApiKeyGetPayload<{ select: typeof DTO_FIELDS }>;

@Injectable()
export class ApiKeyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: ApiKeyVerifier,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async list(workspaceId: string): Promise<ApiKeyDto[]> {
    const rows = await this.prisma.client.apiKey.findMany({
      where: { workspaceId },
      select: DTO_FIELDS,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map((row) => this.toDto(row));
  }

  async create(workspaceId: string, principal: SessionPrincipal, input: CreateApiKeyRequest): Promise<CreatedApiKeyDto> {
    const now = this.clock.now();
    const expiresAt = this.parseExpiry(input.expiresAt);
    const spendingLimitNano = input.spendingLimit ? parseLimit(input.spendingLimit) : null;
    const ownerUserId = input.ownerUserId ?? null;
    const generated = this.keys.generate();

    const row = await this.prisma.client.$transaction(async (tx) => {
      await this.assertOwner(tx, workspaceId, ownerUserId);
      const created = await tx.apiKey.create({
        data: {
          workspaceId,
          keyId: generated.keyId,
          verifier: generated.verifier,
          displayPrefix: generated.displayPrefix,
          name: input.name,
          expiresAt,
          spendingLimitNano,
          ownerUserId,
          createdByUserId: principal.userId,
          createdAt: now,
          ...fromAllowedModels(input.allowedModels),
        },
        select: DTO_FIELDS,
      });
      await this.audit.recordIn(tx, {
        principal,
        workspaceId,
        action: 'apikey.created',
        targetType: 'api_key',
        targetId: created.id,
        metadata: { name: created.name, expiresAt, spendingLimit: input.spendingLimit ?? null, ownerUserId },
      });
      return created;
    });
    return { apiKey: this.toDto(row), secret: generated.key };
  }

  /** Omitted fields stay unchanged. An expired key can be extended; a revoked one is final. */
  async update(
    workspaceId: string,
    principal: SessionPrincipal,
    apiKeyId: string,
    input: UpdateApiKeyRequest,
  ): Promise<ApiKeyDto> {
    const data: Prisma.ApiKeyUncheckedUpdateManyInput = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.expiresAt === undefined ? {} : { expiresAt: this.parseExpiry(input.expiresAt) }),
      ...(input.spendingLimit === undefined
        ? {}
        : { spendingLimitNano: input.spendingLimit === null ? null : parseLimit(input.spendingLimit) }),
      ...(input.allowedModels === undefined ? {} : fromAllowedModels(input.allowedModels)),
      ...(input.ownerUserId === undefined ? {} : { ownerUserId: input.ownerUserId }),
    };
    const row = await this.prisma.client.$transaction(async (tx) => {
      await this.assertOwner(tx, workspaceId, input.ownerUserId ?? null);
      const { count } = await tx.apiKey.updateMany({ where: { id: apiKeyId, workspaceId, status: 'ACTIVE' }, data });
      const current = await this.findIn(tx, workspaceId, apiKeyId);
      if (count === 0) throw keyNotActive();
      await this.audit.recordIn(tx, {
        principal,
        workspaceId,
        action: 'apikey.updated',
        targetType: 'api_key',
        targetId: apiKeyId,
        metadata: { ...input },
      });
      return current;
    });
    return this.toDto(row);
  }

  /**
   * Replace key ID and verifier in one statement: the old secret stops working the moment the new
   * one starts. The record keeps its ID, so spend already counted against the key's cap stays
   * counted and usage history is not split.
   */
  async rotate(workspaceId: string, principal: SessionPrincipal, apiKeyId: string): Promise<CreatedApiKeyDto> {
    const now = this.clock.now();
    const generated = this.keys.generate();
    const row = await this.prisma.client.$transaction(async (tx) => {
      const before = await tx.apiKey.findFirst({ where: { id: apiKeyId, workspaceId }, select: { keyId: true } });
      if (!before) throw AppError.notFound('API key not found');
      // Matching the old key ID lets only one of two concurrent rotations win.
      const { count } = await tx.apiKey.updateMany({
        where: {
          id: apiKeyId,
          workspaceId,
          keyId: before.keyId,
          status: 'ACTIVE',
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        data: {
          keyId: generated.keyId,
          verifier: generated.verifier,
          displayPrefix: generated.displayPrefix,
          rotatedAt: now,
        },
      });
      if (count === 0) throw keyNotActive();
      await this.audit.recordIn(tx, {
        principal,
        workspaceId,
        action: 'apikey.rotated',
        targetType: 'api_key',
        targetId: apiKeyId,
      });
      return this.findIn(tx, workspaceId, apiKeyId);
    });
    return { apiKey: this.toDto(row), secret: generated.key };
  }

  /** Idempotent. 404 for keys of other workspaces. */
  async revoke(workspaceId: string, principal: SessionPrincipal, apiKeyId: string): Promise<ApiKeyDto> {
    const { row, changed } = await this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.apiKey.updateMany({
        where: { id: apiKeyId, workspaceId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: this.clock.now() },
      });
      const current = await this.findIn(tx, workspaceId, apiKeyId);
      if (count > 0) {
        await this.audit.recordIn(tx, {
          principal,
          workspaceId,
          action: 'apikey.revoked',
          targetType: 'api_key',
          targetId: apiKeyId,
          metadata: { name: current.name },
        });
      }
      return { row: current, changed: count > 0 };
    });
    if (changed) this.events.publish({ type: 'apikey.revoked', workspaceId, apiKeyId });
    return this.toDto(row);
  }

  private async findIn(tx: Prisma.TransactionClient, workspaceId: string, id: string): Promise<ApiKeyRow> {
    const row = await tx.apiKey.findFirst({ where: { id, workspaceId }, select: DTO_FIELDS });
    if (!row) throw AppError.notFound('API key not found');
    return row;
  }

  private async assertOwner(tx: Prisma.TransactionClient, workspaceId: string, userId: string | null): Promise<void> {
    if (userId === null) return;
    const owners = await tx.membership.count({
      where: { workspaceId, userId, status: 'ACTIVE', user: { status: 'ACTIVE' } },
    });
    if (owners === 0) throw AppError.badRequest('OWNER_NOT_A_MEMBER', 'The key owner is not an active member');
  }

  private parseExpiry(value: string | null | undefined): Date | null {
    if (!value) return null;
    const expiresAt = new Date(value);
    if (expiresAt <= this.clock.now()) throw AppError.badRequest('EXPIRY_IN_PAST', 'The expiry must be in the future');
    return expiresAt;
  }

  private toDto(row: ApiKeyRow): ApiKeyDto {
    const expired = row.expiresAt !== null && row.expiresAt <= this.clock.now();
    return {
      id: row.id,
      name: row.name,
      prefix: row.displayPrefix,
      status: row.status === 'REVOKED' ? 'REVOKED' : expired ? 'EXPIRED' : 'ACTIVE',
      createdAt: row.createdAt.toISOString(),
      createdByUserId: row.createdByUserId,
      ownerUserId: row.ownerUserId,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      rotatedAt: row.rotatedAt?.toISOString() ?? null,
      spendingLimit: row.spendingLimitNano === null ? null : formatNanoUsd(row.spendingLimitNano),
      allowedModels: toAllowedModels(row),
    };
  }
}

function parseLimit(value: string): NanoUsd {
  const amount = parseNanoUsd(value);
  if (amount > MAX_BIGINT_COLUMN) {
    throw AppError.badRequest('SPENDING_LIMIT_TOO_LARGE', 'The spending limit is too large');
  }
  return amount;
}

function keyNotActive(): AppError {
  return AppError.conflict('API_KEY_NOT_ACTIVE', 'The API key is revoked, expired or was just rotated');
}
