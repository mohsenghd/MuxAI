// Versioned customer prices. A price change publishes a new immutable version; reservations and
// usage records keep the version they were authorized with.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  type AuditPort,
  type Clock,
  type PricingPort,
  type Principal,
  type UnitPrices,
} from '@muxai/contracts';
import { assertPrices, MAX_TARGET_MARGIN_BPS } from '@muxai/billing';
import type { PriceEntry } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction } from '../database.ts';

export interface PublishPriceInput {
  modelId: string;
  prices: UnitPrices;
  /** Per-model gross margin target; `null` or absent = the global default. */
  targetMarginBps?: number | null;
  /** Default: now. */
  effectiveAt?: Date;
  note?: string;
}

export interface ResolvedPrice {
  priceVersionId: string;
  modelId: string;
  effectiveAt: Date;
  unitPrices: UnitPrices;
  /** `null` = the global default applies. */
  targetMarginBps: number | null;
}

type PriceColumns = Omit<PriceEntry, 'id'>;

export function toUnitPrices(entry: PriceColumns): UnitPrices {
  const prices: UnitPrices = {
    input: entry.input,
    cachedInput: entry.cachedInput,
    cacheWrite: entry.cacheWrite,
    output: entry.output,
  };
  if (entry.perImage !== null) prices.perImage = entry.perImage;
  if (entry.perAudioSecond !== null) prices.perAudioSecond = entry.perAudioSecond;
  if (entry.perVideoSecond !== null) prices.perVideoSecond = entry.perVideoSecond;
  if (entry.perRequest !== null) prices.perRequest = entry.perRequest;
  return prices;
}

@Injectable()
export class PricingService implements PricingPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  /** Publish a new public price version for one model. */
  async publishPublicPrice(
    principal: Principal | null,
    input: PublishPriceInput,
  ): Promise<ResolvedPrice> {
    const target = input.targetMarginBps ?? null;
    if (
      target !== null &&
      (!Number.isInteger(target) || target < 0 || target > MAX_TARGET_MARGIN_BPS)
    ) {
      throw AppError.badRequest(
        'INVALID_TARGET_MARGIN',
        'Target margin must be 0 to 9999 basis points',
      );
    }
    try {
      assertPrices(input.prices);
    } catch {
      throw AppError.badRequest('INVALID_PRICE', 'Unit prices must not be negative');
    }
    const now = this.clock.now();
    return inTransaction(this.prisma.client, async (tx) => {
      const version = await tx.priceVersion.create({
        data: {
          scope: 'PUBLIC',
          effectiveAt: input.effectiveAt ?? now,
          createdAt: now,
          createdByUserId: principal?.kind === 'session' ? principal.userId : null,
          note: input.note ?? null,
          entries: {
            create: [{ modelId: input.modelId, ...input.prices, targetMarginBps: target }],
          },
        },
        include: { entries: true },
      });
      await this.audit.record({
        principal,
        workspaceId: null,
        action: 'pricing.published',
        targetType: 'price_version',
        targetId: version.id,
        metadata: {
          modelId: input.modelId,
          targetMarginBps: target,
          prices: Object.fromEntries(
            Object.entries(input.prices).map(([dimension, price]) => [dimension, String(price)]),
          ),
        },
      });
      return {
        priceVersionId: version.id,
        modelId: input.modelId,
        effectiveAt: version.effectiveAt,
        unitPrices: input.prices,
        targetMarginBps: target,
      };
    });
  }

  /**
   * Prices in force for a workspace. Wave 1 resolves the public list; negotiated and reseller
   * scopes slot in here ahead of it, which is why the workspace is already a parameter.
   */
  async resolve(_workspaceId: string, modelIds: string[]): Promise<Map<string, ResolvedPrice>> {
    if (modelIds.length === 0) return new Map();
    const rows = await this.prisma.client.$queryRaw<(PriceColumns & { effectiveAt: Date })[]>`
      SELECT DISTINCT ON (e.model_id)
             e.price_version_id AS "priceVersionId", e.model_id AS "modelId",
             e.input, e.cached_input AS "cachedInput", e.cache_write AS "cacheWrite", e.output,
             e.per_image AS "perImage", e.per_audio_second AS "perAudioSecond",
             e.per_video_second AS "perVideoSecond", e.per_request AS "perRequest",
             e.target_margin_bps AS "targetMarginBps", v.effective_at AS "effectiveAt"
      FROM price_entries e
      JOIN price_versions v ON v.id = e.price_version_id
      WHERE e.model_id = ANY(${modelIds}) AND v.scope::text = 'PUBLIC'
        AND v.effective_at <= ${this.clock.now()}
      ORDER BY e.model_id, v.effective_at DESC, v.sequence DESC`;
    return new Map(
      rows.map((row) => [
        row.modelId,
        {
          priceVersionId: row.priceVersionId,
          modelId: row.modelId,
          effectiveAt: row.effectiveAt,
          unitPrices: toUnitPrices(row),
          targetMarginBps: row.targetMarginBps,
        },
      ]),
    );
  }

  /** Unit prices exactly as published in a version, whatever is current now. */
  async getVersionPrices(priceVersionId: string, modelId: string): Promise<UnitPrices> {
    const entry = await this.prisma.client.priceEntry.findUniqueOrThrow({
      where: { priceVersionId_modelId: { priceVersionId, modelId } },
    });
    return toUnitPrices(entry);
  }

  async getCustomerPrices(
    principal: Principal,
    modelIds: string[],
  ): Promise<Map<string, UnitPrices>> {
    const resolved = await this.resolve(principal.workspaceId, modelIds);
    return new Map([...resolved].map(([modelId, price]) => [modelId, price.unitPrices]));
  }
}
