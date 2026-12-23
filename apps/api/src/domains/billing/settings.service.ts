// Operator-configurable billing settings (single row). Changes never touch history: payments,
// reservations and usage records snapshot what they used.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, type AuditPort, type Principal } from '@muxai/contracts';
import type { BillingSettings } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';
import { inTransaction } from './database.ts';

export interface BillingSettingsPatch {
  tomanPerUsd?: bigint;
  taxBps?: number;
  defaultTargetMarginBps?: number;
  reservationTtlSeconds?: number;
}

const inRange = (value: number | undefined, min: number, max: number) =>
  value === undefined || (Number.isInteger(value) && value >= min && value <= max);

@Injectable()
export class BillingSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  async get(): Promise<BillingSettings> {
    const client = this.prisma.client;
    const row = await client.billingSettings.findUnique({ where: { id: 'default' } });
    if (row) return row;
    await client.billingSettings.createMany({ data: [{ id: 'default' }], skipDuplicates: true });
    return client.billingSettings.findUniqueOrThrow({ where: { id: 'default' } });
  }

  async update(principal: Principal | null, patch: BillingSettingsPatch): Promise<BillingSettings> {
    if (
      (patch.tomanPerUsd !== undefined && patch.tomanPerUsd <= 0n) ||
      !inRange(patch.taxBps, 0, 10_000) ||
      !inRange(patch.defaultTargetMarginBps, 0, 9_999) ||
      !inRange(patch.reservationTtlSeconds, 30, 86_400)
    ) {
      throw AppError.badRequest('INVALID_BILLING_SETTINGS', 'Billing settings are out of range');
    }
    await this.get();
    return inTransaction(this.prisma.client, async (tx) => {
      const updated = await tx.billingSettings.update({
        where: { id: 'default' },
        data: {
          ...patch,
          updatedByUserId: principal?.kind === 'session' ? principal.userId : null,
        },
      });
      await this.audit.record({
        principal,
        workspaceId: null,
        action: 'billing.settings_updated',
        targetType: 'billing_settings',
        targetId: 'default',
        metadata: { ...patch, tomanPerUsd: patch.tomanPerUsd?.toString() },
      });
      return updated;
    });
  }
}
