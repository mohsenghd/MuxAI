import { Inject, Injectable } from '@nestjs/common';
import { AUDIT_PORT } from '@muxai/contracts';
import type { AuditEntry, AuditPort, Principal } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Tx } from './support.ts';

export type Note = (
  entry: Pick<AuditEntry, 'action' | 'targetType' | 'targetId' | 'metadata'> & {
    /** Default: a platform-level action. */
    workspaceId?: string | null;
  },
) => Promise<void>;

/** Runs a change and its audit entries in one transaction: both are stored or neither is. */
@Injectable()
export class AuditedChanges {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  run<T>(principal: Principal, change: (tx: Tx, note: Note) => Promise<T>): Promise<T> {
    return this.prisma.client.$transaction((tx) =>
      change(tx, (entry) =>
        this.audit.record({ principal, workspaceId: null, ...entry }, { transaction: tx }),
      ),
    );
  }
}
