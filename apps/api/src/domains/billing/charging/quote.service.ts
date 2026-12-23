// What a request may cost at most, and at which price. Shared by wallet and allowance funding.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  BillingError,
  CLOCK,
  DIRECTORY_PORT,
  principalActor,
  type Authorization,
  type AuthorizeInput,
  type Clock,
  type DirectoryPort,
  type NanoUsd,
  type UnitPrices,
} from '@muxai/contracts';
import {
  discountedPrices,
  maximumAuthorizedCost,
  maxLandedUnitCosts,
  unpricedEstimateDimensions,
} from '@muxai/billing';
import type { BillingFunding, Prisma, Reservation } from '@muxai/database';
import type { Tx } from '../database.ts';
import type { Spender } from '../budgets/budgets.service.ts';
import { PricingService, type ResolvedPrice } from '../pricing/pricing.service.ts';
import { VolumeDiscountsService } from '../pricing/volume-discounts.service.ts';
import { BillingSettingsService } from '../settings.service.ts';

export interface PreparedRequest {
  input: AuthorizeInput;
  spender: Spender;
  price: ResolvedPrice;
  maximum: NanoUsd;
  discountBps: number;
  targetMarginBps: number;
  now: Date;
  expiresAt: Date;
}

@Injectable()
export class QuoteService {
  constructor(
    private readonly pricing: PricingService,
    private readonly discounts: VolumeDiscountsService,
    private readonly settings: BillingSettingsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async maximum(input: Omit<AuthorizeInput, 'requestId'>): Promise<NanoUsd> {
    return (await this.quote(input, input.principal.workspaceId)).maximum;
  }

  /** Everything `authorize` needs that does not depend on a balance. */
  async prepare(input: AuthorizeInput): Promise<PreparedRequest> {
    const { workspaceId } = input.principal;
    const workspace = await this.directory.getWorkspace(workspaceId);
    if (!workspace) throw AppError.notFound('Workspace not found');
    if (workspace.status !== 'ACTIVE') {
      throw new BillingError('WORKSPACE_SUSPENDED', 'The workspace is suspended');
    }
    const [{ price, maximum, discountBps }, settings] = await Promise.all([
      this.quote(input, workspace),
      this.settings.get(),
    ]);
    const now = this.clock.now();
    return {
      input,
      spender: { workspaceId, ...principalActor(input.principal) },
      price,
      maximum,
      discountBps,
      targetMarginBps: price.targetMarginBps ?? settings.defaultTargetMarginBps,
      now,
      expiresAt: new Date(now.getTime() + settings.reservationTtlSeconds * 1000),
    };
  }

  private async quote(
    input: Omit<AuthorizeInput, 'requestId'>,
    workspace: Parameters<PricingService['resolve']>[0],
  ): Promise<{ price: ResolvedPrice; maximum: NanoUsd; discountBps: number }> {
    const { modelId, estimate } = input;
    const listed = (await this.pricing.resolve(workspace, [modelId])).get(modelId);
    if (!listed) throw new BillingError('MODEL_NOT_PRICED', 'This model has no price', { modelId });
    const discountBps =
      input.funding === 'wallet' ? await this.discounts.rateFor(input.principal.workspaceId) : 0;
    const price = { ...listed, unitPrices: discountedPrices(listed.unitPrices, discountBps) };
    const unpriced = unpricedEstimateDimensions(estimate, price.unitPrices);
    if (unpriced.length > 0) {
      throw new BillingError(
        'MODEL_NOT_PRICED',
        'This model has no price for the requested usage',
        {
          modelId,
          dimensions: unpriced,
        },
      );
    }
    return { price, discountBps, maximum: maximumAuthorizedCost(estimate, price.unitPrices) };
  }

  /** Insert the hold. The caller has already checked and will move the money or allowance. */
  createReservation(
    tx: Tx,
    prepared: PreparedRequest,
    funding: { funding: BillingFunding; budgetIds: string[]; allowanceMeterId: string | null },
  ): Promise<Reservation> {
    const { input, spender, price } = prepared;
    return tx.reservation.create({
      data: {
        requestId: input.requestId,
        workspaceId: spender.workspaceId,
        userId: spender.userId,
        apiKeyId: spender.apiKeyId,
        modelId: input.modelId,
        surface: input.surface ?? (input.principal.kind === 'api_key' ? 'api' : 'studio_chat'),
        status: 'HELD',
        amount: prepared.maximum,
        priceVersionId: price.priceVersionId,
        targetMarginBps: prepared.targetMarginBps,
        discountBps: prepared.discountBps,
        estimate: { ...input.estimate } satisfies Prisma.InputJsonObject,
        expiresAt: prepared.expiresAt,
        createdAt: prepared.now,
        ...funding,
      },
    });
  }

  /**
   * A repeat of the same request returns the open hold. A finished request is refused: handing
   * out its closed reservation would let the caller execute again without paying.
   */
  async repeated(
    tx: Tx,
    existing: Reservation,
    prepared: PreparedRequest,
    funding: BillingFunding,
  ): Promise<Authorization> {
    const { input, spender } = prepared;
    if (
      existing.funding !== funding ||
      existing.workspaceId !== spender.workspaceId ||
      existing.modelId !== input.modelId ||
      existing.userId !== spender.userId ||
      existing.apiKeyId !== spender.apiKeyId ||
      existing.status !== 'HELD'
    ) {
      throw requestIdConflict();
    }
    return toAuthorization(existing, await this.pricing.pricesOf(existing, tx));
  }
}

export function requestIdConflict(): AppError {
  return AppError.conflict('REQUEST_ID_CONFLICT', 'This request ID has already been used');
}

export function toAuthorization(reservation: Reservation, unitPrices: UnitPrices): Authorization {
  return {
    reservationId: reservation.id,
    reserved: reservation.amount,
    priceVersionId: reservation.priceVersionId,
    unitPrices,
    maxLandedUnitCosts: maxLandedUnitCosts(unitPrices, reservation.targetMarginBps),
  };
}
