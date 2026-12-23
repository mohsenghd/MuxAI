import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type AuditEntry, type AuditPort, type AuditWriteOptions, type Clock, type Principal } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { toSafeJson } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { currentRequestContext } from '../../../common/request-context.ts';

function actorOf(principal: Principal | null): { actorType: 'USER' | 'API_KEY' | 'SYSTEM'; actorId: string | null } {
  if (!principal) return { actorType: 'SYSTEM', actorId: null };
  return principal.kind === 'session'
    ? { actorType: 'USER', actorId: principal.userId }
    : { actorType: 'API_KEY', actorId: principal.apiKeyId };
}

@Injectable()
export class AuditService implements AuditPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Rejects when the entry cannot be written; callers must not swallow that silently. With
   * `transaction` the entry commits or rolls back together with the caller's work.
   */
  async record(entry: AuditEntry, options: AuditWriteOptions = {}): Promise<void> {
    // The contract cannot name Prisma types; this is the only place that restores them.
    const tx = options.transaction as Prisma.TransactionClient | undefined;
    await this.recordIn(tx ?? this.prisma.client, entry);
  }

  /** Write the entry in the caller's transaction, so the action and its trail commit together. */
  async recordIn(
    tx: Prisma.TransactionClient,
    entry: AuditEntry,
    actor: { actorType: 'USER' | 'API_KEY' | 'SYSTEM'; actorId: string | null } = actorOf(entry.principal),
  ): Promise<void> {
    const context = currentRequestContext();
    await tx.auditLogEntry.create({
      data: {
        occurredAt: this.clock.now(),
        workspaceId: entry.workspaceId,
        ...actor,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        metadata: toSafeJson(entry.metadata ?? {}) as Prisma.InputJsonObject,
        requestId: context?.requestId ?? null,
        ip: context?.ip ?? null,
      },
      select: { id: true },
    });
  }
}
