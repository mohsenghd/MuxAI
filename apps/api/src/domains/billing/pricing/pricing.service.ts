// Versioned customer prices. A price change publishes a new immutable version; reservations and
// usage records keep the version they were authorized with.
//
// Resolution per model: negotiated workspace price, then the reseller's list (for the reseller
// and its customers), then the public price. A withdrawn price falls through to the next list.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  type AuditPort,
  type Clock,
  type DirectoryPort,
  type PricingPort,
  type Principal,
  type UnitPrices,
  type VolumeDiscountDto,
  type WorkspaceSummary,
} from '@muxai/contracts';
import { assertPrices, discountedPrices, MAX_TARGET_MARGIN_BPS } from '@muxai/billing';
import type { PriceEntry, PriceScope, PriceVersion } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { afterCursor, inTransaction, NEWEST_FIRST, type Tx } from '../database.ts';

import { watchingMargins } from './margin-watch.ts';
import { MinimumPriceGuard, type PriceViolation } from './minimum-price.guard.ts';
import {
  formatTier,
  toVolumeDiscountDto,
  VolumeDiscountsService,
  type DiscountTier,
} from './volume-discounts.service.ts';

/** PUBLIC, or a list that belongs to one reseller or customer workspace. */
export type PriceList =
  { scope: 'PUBLIC' } | { scope: 'RESELLER' | 'WORKSPACE'; workspaceId: string };

export interface PublishPriceInput {
  modelId: string;
  prices: UnitPrices;
  /** Per-model gross margin target; `null` or absent = the public price's, then the default. */
  targetMarginBps?: number | null;
  /** Default: now. */
  effectiveAt?: Date;
  /** Publish below the minimum price. Audited with what was violated. */
  overrideMinimumPrice?: boolean;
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

export type PriceRow = PriceEntry & { priceVersion: PriceVersion };

const PRIORITY: Record<PriceScope, number> = { WORKSPACE: 0, RESELLER: 1, PUBLIC: 2 };

export function toUnitPrices(entry: PriceEntry): UnitPrices {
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
    private readonly discounts: VolumeDiscountsService,
    private readonly guard: MinimumPriceGuard,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    private readonly moduleRef: ModuleRef,
  ) {}

  // ------------------------------------------------------------------ publishing

  publishPublicPrice(
    principal: Principal | null,
    input: PublishPriceInput,
  ): Promise<ResolvedPrice> {
    return this.publish(principal, { scope: 'PUBLIC' }, input);
  }

  async publish(
    principal: Principal | null,
    list: PriceList,
    input: PublishPriceInput,
  ): Promise<ResolvedPrice> {
    await this.assertListOwner(list);
    return toResolved(await this.write(principal, list, input, false));
  }

  /** Stop pricing a model in this list. The next list applies; without one it is not sold. */
  async withdraw(
    principal: Principal,
    list: PriceList,
    modelId: string,
    note?: string,
  ): Promise<PriceRow> {
    const current = (await this.current(list, [modelId])).find((row) => !row.withdrawn);
    if (!current)
      throw AppError.conflict('MODEL_NOT_PRICED', 'The model has no price in this list');
    return this.write(
      principal,
      list,
      {
        modelId,
        prices: toUnitPrices(current),
        targetMarginBps: current.targetMarginBps,
        ...(note ? { note } : {}),
      },
      true,
    );
  }

  /** Per-model margin target: a new public version with unchanged prices. */
  async setModelMargin(
    principal: Principal,
    modelId: string,
    targetMarginBps: number | null,
    options: { note?: string; overrideMinimumPrice?: boolean } = {},
  ): Promise<PriceRow> {
    const current = (await this.current({ scope: 'PUBLIC' }, [modelId])).find(
      (row) => !row.withdrawn,
    );
    if (!current) throw AppError.conflict('MODEL_NOT_PRICED', 'The model has no public price');
    const input = {
      modelId,
      prices: toUnitPrices(current),
      targetMarginBps,
      note: options.note ?? 'margin target changed',
      ...(options.overrideMinimumPrice ? { overrideMinimumPrice: true } : {}),
    };
    return this.write(principal, { scope: 'PUBLIC' }, input, false);
  }

  private async write(
    principal: Principal | null,
    list: PriceList,
    input: PublishPriceInput,
    withdrawn: boolean,
  ): Promise<PriceRow> {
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
      throw AppError.badRequest('INVALID_AMOUNT', 'Unit prices must not be negative');
    }
    const overridden = withdrawn ? [] : await this.enforceMinimum(list, input, target);
    const store = () => this.store(principal, list, input, withdrawn, overridden);
    return watchingMargins(this.moduleRef, store, {
      modelIds: [input.modelId],
      at: input.effectiveAt,
    });
  }

  private store(
    principal: Principal | null,
    list: PriceList,
    input: PublishPriceInput,
    withdrawn: boolean,
    overridden: PriceViolation[],
  ): Promise<PriceRow> {
    const target = input.targetMarginBps ?? null;
    const now = this.clock.now();
    return inTransaction(this.prisma.client, async (tx) => {
      const { entries, ...priceVersion } = await tx.priceVersion.create({
        data: {
          scope: list.scope,
          scopeWorkspaceId: ownerOf(list),
          effectiveAt: input.effectiveAt ?? now,
          createdAt: now,
          createdByUserId: principal?.kind === 'session' ? principal.userId : null,
          note: input.note ?? null,
          entries: {
            create: [
              { modelId: input.modelId, ...input.prices, targetMarginBps: target, withdrawn },
            ],
          },
        },
        include: { entries: true },
      });
      const entry = entries[0];
      if (!entry) throw new Error('price entry was not created');
      await this.audit.record(
        {
          principal,
          workspaceId: ownerOf(list),
          action: withdrawn ? 'pricing.withdrawn' : 'pricing.published',
          targetType: 'price_version',
          targetId: priceVersion.id,
          metadata: {
            scope: list.scope,
            modelId: input.modelId,
            targetMarginBps: target,
            effectiveAt: priceVersion.effectiveAt.toISOString(),
            ...(overridden.length > 0 ? { minimumPriceOverridden: overridden } : {}),
            prices: Object.fromEntries(
              Object.entries(input.prices).map(([dimension, price]) => [dimension, String(price)]),
            ),
          },
        },
        { transaction: tx },
      );
      return { ...entry, priceVersion };
    });
  }

  private async enforceMinimum(
    list: PriceList,
    { modelId, prices, overrideMinimumPrice }: PublishPriceInput,
    ownTarget: number | null,
  ): Promise<PriceViolation[]> {
    let targetMarginBps = ownTarget;
    if (targetMarginBps === null && list.scope !== 'PUBLIC') {
      const [row] = await this.current({ scope: 'PUBLIC' }, [modelId]);
      if (row && !row.withdrawn) targetMarginBps = row.targetMarginBps;
    }
    const discountBps = await this.discounts.largestFor(
      list.scope === 'WORKSPACE' ? list.workspaceId : null,
    );
    const check = { modelId, prices, targetMarginBps, discountBps };
    return this.guard.enforce([check], overrideMinimumPrice ?? false);
  }

  // ------------------------------------------------------------------ volume discounts

  /** Replace the schedule of one workspace, or the general one (`workspaceId` null). */
  async publishDiscounts(
    principal: Principal,
    input: {
      workspaceId: string | null;
      tiers: DiscountTier[];
      note?: string;
      overrideMinimumPrice?: boolean;
    },
  ): Promise<VolumeDiscountDto> {
    const { workspaceId, tiers } = input;
    const workspace = workspaceId ? await this.directory.getWorkspace(workspaceId) : null;
    if (workspaceId && !workspace) throw AppError.notFound('Workspace not found');
    const discountBps = tiers.at(-1)?.discountBps ?? 0;
    const rows = workspace ? await this.listsOf(workspace) : await this.everyCurrentPrice();
    const publicMargin = new Map(
      (await this.current({ scope: 'PUBLIC' })).map((row) => [row.modelId, row.targetMarginBps]),
    );
    const overridden = await this.guard.enforce(
      discountBps === 0
        ? []
        : rows.map((row) => ({
            modelId: row.modelId,
            prices: toUnitPrices(row),
            targetMarginBps: row.targetMarginBps ?? publicMargin.get(row.modelId) ?? null,
            discountBps,
          })),
      input.overrideMinimumPrice ?? false,
    );
    const now = this.clock.now();
    const store = () =>
      inTransaction(this.prisma.client, async (tx) => {
        const version = await tx.volumeDiscountVersion.create({
          data: {
            scopeWorkspaceId: workspaceId,
            tiers: tiers.map(formatTier),
            note: input.note ?? null,
            createdAt: now,
            createdByUserId: principal.kind === 'session' ? principal.userId : null,
          },
        });
        await this.audit.record(
          {
            principal,
            workspaceId,
            action: 'pricing.volume_discount_published',
            targetType: 'volume_discount_version',
            targetId: version.id,
            metadata: {
              tiers: tiers.map(formatTier),
              ...(overridden.length > 0 ? { minimumPriceOverridden: overridden } : {}),
            },
          },
          { transaction: tx },
        );
        return toVolumeDiscountDto(version);
      });
    return watchingMargins(this.moduleRef, store);
  }

  /** Prices one workspace may pay, from every list that applies to it. */
  private async listsOf(workspace: WorkspaceSummary): Promise<PriceRow[]> {
    return (await this.latest(listsFor(workspace))).filter((row) => !row.withdrawn);
  }

  /** The price in force of every list, public and private, now or `at` a later time. */
  async everyCurrentPrice(modelIds?: string[], at?: Date): Promise<PriceRow[]> {
    const owners = await this.prisma.client.priceVersion.findMany({
      distinct: ['scope', 'scopeWorkspaceId'],
      select: { scope: true, scopeWorkspaceId: true },
    });
    const lists = owners.map(({ scope, scopeWorkspaceId }): PriceList =>
      scope === 'PUBLIC' || !scopeWorkspaceId
        ? { scope: 'PUBLIC' }
        : { scope, workspaceId: scopeWorkspaceId },
    );
    return (await this.latest(lists, modelIds, at)).filter((row) => !row.withdrawn);
  }

  private async assertListOwner(list: PriceList): Promise<void> {
    if (list.scope === 'PUBLIC') return;
    const workspace = await this.directory.getWorkspace(list.workspaceId);
    if (!workspace) throw AppError.notFound('Workspace not found');
    if (list.scope === 'RESELLER' && !workspace.isReseller) {
      throw AppError.conflict('NOT_A_RESELLER', 'The workspace is not a reseller');
    }
  }

  // ------------------------------------------------------------------ reading

  /** Version in force now per model of one list, including withdrawn entries. */
  current(list: PriceList, modelIds?: string[]): Promise<PriceRow[]> {
    return this.latest([list], modelIds);
  }

  history(
    filter: {
      modelId?: string | undefined;
      scope?: PriceScope | undefined;
      workspaceId?: string | undefined;
    },
    page: { cursor?: string | undefined; limit: number },
  ) {
    return this.prisma.client.priceVersion.findMany({
      where: {
        ...(filter.scope ? { scope: filter.scope } : {}),
        ...(filter.workspaceId ? { scopeWorkspaceId: filter.workspaceId } : {}),
        ...(filter.modelId ? { entries: { some: { modelId: filter.modelId } } } : {}),
        ...afterCursor(page.cursor),
      },
      include: { entries: true },
      orderBy: NEWEST_FIRST,
      take: page.limit + 1,
    });
  }

  private async latest(
    lists: PriceList[],
    modelIds?: string[],
    at: Date = this.clock.now(),
  ): Promise<PriceRow[]> {
    const found = await Promise.all(
      lists.map(
        (list) => this.prisma.client.$queryRaw<{ id: string }[]>`
          SELECT DISTINCT ON (e.model_id) e.id
          FROM price_entries e
          JOIN price_versions v ON v.id = e.price_version_id
          WHERE v.scope::text = ${list.scope}
            AND v.scope_workspace_id IS NOT DISTINCT FROM ${ownerOf(list)}
            AND v.effective_at <= ${at}
            AND (${modelIds === undefined} OR e.model_id = ANY(${modelIds ?? []}))
          ORDER BY e.model_id, v.effective_at DESC, v.sequence DESC`,
      ),
    );
    const ids = found.flat().map((row) => row.id);
    if (ids.length === 0) return [];
    return this.prisma.client.priceEntry.findMany({
      where: { id: { in: ids } },
      include: { priceVersion: true },
      orderBy: { modelId: 'asc' },
    });
  }

  /** Prices in force for a workspace. Pass the summary when it is already loaded. */
  async resolve(
    workspace: string | WorkspaceSummary,
    modelIds: string[],
  ): Promise<Map<string, ResolvedPrice>> {
    if (modelIds.length === 0) return new Map();
    const summary =
      typeof workspace === 'string' ? await this.directory.getWorkspace(workspace) : workspace;
    const lists: PriceList[] = summary ? listsFor(summary) : [{ scope: 'PUBLIC' }];
    const chosen = new Map<string, PriceRow>();
    const publicMargin = new Map<string, number | null>();
    for (const row of await this.latest(lists, modelIds)) {
      if (row.withdrawn) continue;
      if (row.priceVersion.scope === 'PUBLIC') publicMargin.set(row.modelId, row.targetMarginBps);
      const best = chosen.get(row.modelId);
      if (!best || PRIORITY[row.priceVersion.scope] < PRIORITY[best.priceVersion.scope]) {
        chosen.set(row.modelId, row);
      }
    }
    return new Map(
      [...chosen].map(([modelId, row]) => {
        const price = toResolved(row);
        return [
          modelId,
          { ...price, targetMarginBps: price.targetMarginBps ?? publicMargin.get(modelId) ?? null },
        ];
      }),
    );
  }

  getVersion(
    priceVersionId: string,
    modelId: string,
    db: Tx = this.prisma.client,
  ): Promise<PriceRow> {
    return db.priceEntry.findUniqueOrThrow({
      where: { priceVersionId_modelId: { priceVersionId, modelId } },
      include: { priceVersion: true },
    });
  }

  /** Unit prices exactly as published in a version, whatever is current now. */
  async getVersionPrices(priceVersionId: string, modelId: string, db?: Tx): Promise<UnitPrices> {
    return toUnitPrices(await this.getVersion(priceVersionId, modelId, db));
  }

  /**
   * What a reserved request costs: its price version less the discount it was authorized with.
   * Inside a transaction pass it as `db`: a caller that holds a row lock and asks the pool for a
   * second connection waits forever when the others in the pool wait for that lock.
   */
  async pricesOf(
    request: { priceVersionId: string; modelId: string; discountBps: number },
    db?: Tx,
  ): Promise<UnitPrices> {
    const prices = await this.getVersionPrices(request.priceVersionId, request.modelId, db);
    return discountedPrices(prices, request.discountBps);
  }

  /** List prices less the volume discount that applies now: what a request would pay. */
  async getCustomerPrices(
    principal: Principal,
    modelIds: string[],
  ): Promise<Map<string, UnitPrices>> {
    const resolved = await this.resolve(principal.workspaceId, modelIds);
    const discountBps = resolved.size > 0 ? await this.discounts.rateFor(principal.workspaceId) : 0;
    return new Map(
      [...resolved].map(([modelId, price]) => [
        modelId,
        discountedPrices(price.unitPrices, discountBps),
      ]),
    );
  }
}

function listsFor(workspace: WorkspaceSummary): PriceList[] {
  const lists: PriceList[] = [
    { scope: 'PUBLIC' },
    { scope: 'WORKSPACE', workspaceId: workspace.id },
  ];
  const reseller = workspace.isReseller ? workspace.id : workspace.resellerWorkspaceId;
  if (reseller) lists.push({ scope: 'RESELLER', workspaceId: reseller });
  return lists;
}

function ownerOf(list: PriceList): string | null {
  return list.scope === 'PUBLIC' ? null : list.workspaceId;
}

function toResolved(row: PriceRow): ResolvedPrice {
  return {
    priceVersionId: row.priceVersionId,
    modelId: row.modelId,
    effectiveAt: row.priceVersion.effectiveAt,
    unitPrices: toUnitPrices(row),
    targetMarginBps: row.targetMarginBps,
  };
}
