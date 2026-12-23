// Operator-configurable billing settings (single row). Changes never touch history: payments,
// reservations and usage records snapshot what they used.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  isValidIban,
  type AuditPort,
  type Clock,
  type PayeeDto,
  type Principal,
  type SellerDto,
} from '@muxai/contracts';
import type { BillingSettings } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';
import { inTransaction } from './database.ts';
import { watchingMargins } from './pricing/margin-watch.ts';

export interface BillingSettingsPatch {
  tomanPerUsd?: bigint;
  taxBps?: number;
  defaultTargetMarginBps?: number;
  reservationTtlSeconds?: number;
  exchangeValidHours?: number;
  exchangeNoticeHours?: number;
  walletAlertPercents?: number[];
  budgetAlertPercents?: number[];
  marginWarningBps?: number;
  sellerLegalName?: string | null;
  sellerAddress?: string | null;
  sellerTaxId?: string | null;
  payeeBankName?: string | null;
  payeeAccountHolder?: string | null;
  payeeAccountNumber?: string | null;
  payeeIban?: string | null;
}

/**
 * Validity of the Toman rate. A rate no operator ever set or confirmed is stale. Warning only:
 * a stale rate still prices payment requests, which keep the rate they were made with.
 */
export function exchangeRateState(
  settings: Pick<BillingSettings, 'exchangeSetAt' | 'exchangeValidHours' | 'exchangeNoticeHours'>,
  now: Date,
) {
  const expires = settings.exchangeSetAt
    ? settings.exchangeSetAt.getTime() + settings.exchangeValidHours * HOUR_MS
    : null;
  const notice = expires === null ? null : expires - settings.exchangeNoticeHours * HOUR_MS;
  const stale = expires === null || expires <= now.getTime();
  return {
    expiresAt: expires === null ? null : new Date(expires),
    noticeAt: notice === null ? null : new Date(notice),
    stale,
    expiresSoon: !stale && notice !== null && notice <= now.getTime(),
  };
}

/** Who issues an invoice and where it is paid. */
export interface InvoiceParties {
  seller: SellerDto;
  payee: PayeeDto;
}

export function invoiceParties(settings: BillingSettings): InvoiceParties {
  return {
    seller: {
      legalName: settings.sellerLegalName,
      address: settings.sellerAddress,
      taxId: settings.sellerTaxId,
    },
    payee: {
      bankName: settings.payeeBankName,
      accountHolder: settings.payeeAccountHolder,
      accountNumber: settings.payeeAccountNumber,
      iban: settings.payeeIban,
    },
  };
}

const HOUR_MS = 3_600_000;

const validPercents = (values: number[] | undefined) =>
  values === undefined ||
  (values.length >= 1 && values.length <= 10 && values.every((value) => inRange(value, 1, 100)));
const ascending = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);

const inRange = (value: number | undefined, min: number, max: number) =>
  value === undefined || (Number.isInteger(value) && value >= min && value <= max);

@Injectable()
export class BillingSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly moduleRef: ModuleRef,
  ) {}

  async get(): Promise<BillingSettings> {
    const client = this.prisma.client;
    const row = await client.billingSettings.findUnique({ where: { id: 'default' } });
    if (row) return row;
    await client.billingSettings.createMany({ data: [{ id: 'default' }], skipDuplicates: true });
    return client.billingSettings.findUniqueOrThrow({ where: { id: 'default' } });
  }

  /** `confirmRate` renews the validity of an exchange rate that did not change. */
  async update(
    principal: Principal | null,
    patch: BillingSettingsPatch,
    { confirmRate = false }: { confirmRate?: boolean } = {},
  ): Promise<BillingSettings> {
    if (
      (patch.tomanPerUsd !== undefined && patch.tomanPerUsd <= 0n) ||
      !inRange(patch.taxBps, 0, 10_000) ||
      !inRange(patch.defaultTargetMarginBps, 0, 9_999) ||
      !inRange(patch.reservationTtlSeconds, 30, 86_400) ||
      !inRange(patch.exchangeValidHours, 1, 8_760) ||
      !inRange(patch.exchangeNoticeHours, 0, 8_759) ||
      !inRange(patch.marginWarningBps, 0, 9_999) ||
      !validPercents(patch.walletAlertPercents) ||
      !validPercents(patch.budgetAlertPercents) ||
      (typeof patch.payeeIban === 'string' && !isValidIban(patch.payeeIban))
    ) {
      throw outOfRange();
    }
    await this.get();
    const store = () => this.store(principal, patch, confirmRate);
    const movesMargins =
      patch.marginWarningBps !== undefined || patch.defaultTargetMarginBps !== undefined;
    return movesMargins ? watchingMargins(this.moduleRef, store) : store();
  }

  private store(
    principal: Principal | null,
    patch: BillingSettingsPatch,
    confirmRate: boolean,
  ): Promise<BillingSettings> {
    return inTransaction(this.prisma.client, async (tx) => {
      await tx.$queryRaw`SELECT id FROM billing_settings WHERE id = 'default' FOR UPDATE`;
      const before = await tx.billingSettings.findUniqueOrThrow({ where: { id: 'default' } });
      const { walletAlertPercents: wallet, budgetAlertPercents: budget } = patch;
      const validHours = patch.exchangeValidHours ?? before.exchangeValidHours;
      if ((patch.exchangeNoticeHours ?? before.exchangeNoticeHours) >= validHours) {
        throw outOfRange();
      }
      const newRate = patch.tomanPerUsd !== undefined && patch.tomanPerUsd !== before.tomanPerUsd;
      const updated = await tx.billingSettings.update({
        where: { id: 'default' },
        data: {
          ...patch,
          ...(wallet ? { walletAlertPercents: ascending(wallet) } : {}),
          ...(budget ? { budgetAlertPercents: ascending(budget) } : {}),
          // Saving a form with the old rate in it is not a confirmation.
          ...(newRate || confirmRate ? { exchangeSetAt: this.clock.now() } : {}),
          updatedByUserId: principal?.kind === 'session' ? principal.userId : null,
        },
      });
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'billing.settings_updated',
          targetType: 'billing_settings',
          targetId: 'default',
          // Old and new values: a changed bank account must be traceable.
          metadata: { changes: changesBetween(before, updated) },
        },
        { transaction: tx },
      );
      return updated;
    });
  }
}

function outOfRange(): AppError {
  return AppError.badRequest('INVALID_BILLING_SETTINGS', 'Billing settings are out of range');
}

function changesBetween(before: BillingSettings, after: BillingSettings) {
  const text = (value: BillingSettings[keyof BillingSettings]) => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.join(', ');
    return typeof value === 'bigint' ? value.toString() : value;
  };
  const keys = Object.keys(after) as (keyof BillingSettings)[];
  return Object.fromEntries(
    keys
      .filter((key) => key !== 'updatedAt' && key !== 'updatedByUserId')
      .map((key) => [key, { from: text(before[key]), to: text(after[key]) }] as const)
      .filter(([, change]) => change.from !== change.to),
  );
}
