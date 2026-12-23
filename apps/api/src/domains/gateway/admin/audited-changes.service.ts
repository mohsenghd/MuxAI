import { Inject, Injectable, Logger } from '@nestjs/common';
import { AUDIT_PORT } from '@muxai/contracts';
import type { AuditEntry, AuditPort, Principal } from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Tx } from './support.ts';

export type Note = (
  entry: Pick<AuditEntry, 'action' | 'targetType' | 'targetId' | 'metadata'> & {
    /** Default: a platform-level action. */
    workspaceId?: string | null;
  },
) => void;

/**
 * Runs a change in a transaction and writes its audit entries after the commit. AuditPort uses its
 * own connection, so an entry written earlier would survive a rollback.
 */
@Injectable()
export class AuditedChanges {
  private readonly logger = new Logger('GatewayAudit');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  async run<T>(principal: Principal, change: (tx: Tx, note: Note) => Promise<T>): Promise<T> {
    const entries: AuditEntry[] = [];
    const result = await this.prisma.client.$transaction((tx) =>
      change(tx, (entry) => entries.push({ principal, workspaceId: null, ...entry })),
    );
    for (const entry of entries) {
      try {
        await this.audit.record(entry);
      } catch (error) {
        // The change is committed: reporting a failure would invite a repeat, for example a
        // second credit purchase. The log line keeps the trail.
        this.logger.error(
          `AUDIT ENTRY LOST action=${entry.action} target=${entry.targetType}:${entry.targetId}: ${describeError(error)}`,
        );
      }
    }
    return result;
  }
}
