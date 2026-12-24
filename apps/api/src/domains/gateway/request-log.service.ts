import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, GatewayError, principalActor } from '@muxai/contracts';
import type {
  AuthorizeInput,
  Clock,
  Funding,
  GatewayDispatchPort,
  NormalizedUsage,
  Principal,
  RouteAttempt,
  Settlement,
  UnitPrices,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';
import { storedOverage } from './overage.ts';
import { IdempotencyService, KeyTakenError, type IdempotencyKey } from './idempotency.service.ts';

/** Error code of a request given up because its process died before dispatch. */
const ABANDONED = 'abandoned';
/** The same after the dispatch. */
const INTERRUPTED = 'interrupted';

export interface RequestDescription {
  requestId: string;
  principal: Principal;
  modelId: string;
  dialect:
    | 'openai_chat'
    | 'openai_responses'
    | 'openai_embeddings'
    | 'anthropic_messages'
    | 'gemini'
    | 'internal';
  surface: NonNullable<AuthorizeInput['surface']>;
  funding: Funding;
  stream: boolean;
  idempotency?: IdempotencyKey | undefined;
}

/** Operator-side facts about an attempt that billing does not receive. */
export interface AttemptNote {
  errorCode?: string;
  /** Sanitized by the adapter. */
  errorDetail?: string;
  /** nUSD at supplier prices; null = could not be metered. */
  supplierCost: bigint | null;
  /** Supply pool the source was reached through. */
  poolId?: string;
}

export interface RequestResult {
  reservationId: string;
  status: 'COMPLETED' | 'PARTIAL' | 'FAILED';
  errorCode: string | null;
  finishReason: string | null;
  usage: NormalizedUsage;
  attempts: RouteAttempt[];
  notes: ReadonlyMap<RouteAttempt, AttemptNote>;
  firstContentMs: number | null;
  totalMs: number;
}

/** As decimal nUSD strings. */
const storedUnitCosts = (costs: UnitPrices | null) =>
  costs === null
    ? Prisma.DbNull
    : Object.fromEntries(Object.entries(costs).map(([key, value]) => [key, String(value)]));

/**
 * Operational record of each request: identifiers, timings, token counts. Prompts, responses and
 * tool data never reach this service.
 */
@Injectable()
export class RequestLogService implements GatewayDispatchPort {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly idempotency: IdempotencyService,
  ) {}

  /**
   * The primary key makes a request ID single-use: a repeat cannot execute twice. An idempotency
   * key is taken together with it, or the request is refused.
   */
  async open(input: RequestDescription): Promise<void> {
    const actor = principalActor(input.principal);
    const { client } = this.prisma;
    const { requestId, idempotency } = input;
    const create = (db: Pick<typeof client, 'gatewayRequest'>): Promise<unknown> =>
      db.gatewayRequest.create({
        data: {
          id: requestId,
          workspaceId: input.principal.workspaceId,
          principalKind: input.principal.kind,
          userId: actor.userId,
          apiKeyId: actor.apiKeyId,
          modelId: input.modelId,
          dialect: input.dialect,
          surface: input.surface,
          funding: input.funding,
          stream: input.stream,
          createdAt: this.clock.now(),
        },
      });
    try {
      if (idempotency) {
        await client.$transaction(async (tx) => {
          await this.idempotency.claim(tx, idempotency, requestId);
          await create(tx);
        });
      } else await create(client);
    } catch (error) {
      if (idempotency && error instanceof KeyTakenError)
        return this.idempotency.refuseTaken(idempotency);
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new GatewayError('invalid_request', 'This request ID has already been used.', {
          reason: 'duplicate_request_id',
        });
      }
      throw error;
    }
  }

  async refused(requestId: string, errorCode: string): Promise<void> {
    await this.prisma.client.gatewayRequest.update({
      where: { id: requestId },
      data: { status: 'REJECTED', errorCode, completedAt: this.clock.now() },
    });
  }

  /**
   * Must complete right before every upstream call: `dispatchedAt` NULL proves none was made. Fails
   * when the request was given up meanwhile (`claimUndispatched`, `closeInterrupted`): a process
   * that was only suspended sends nothing more once it wakes up. Each of the three is one statement
   * on this row, so exactly one of them wins; the deadline counts from the latest attempt.
   */
  async dispatching(requestId: string, reservationId: string): Promise<void> {
    const { count } = await this.prisma.client.gatewayRequest.updateMany({
      where: { id: requestId, status: 'PENDING' },
      data: { reservationId, settlement: 'HELD', dispatchedAt: this.clock.now() },
    });
    if (count === 0) throw new Error('the request was given up before it was dispatched');
  }

  /**
   * Returns those of the requests that never reached a provider and, from now on, never will: they
   * are closed here atomically. Their holds can be released without review. A request that is
   * missing from the answer was dispatched or is unknown.
   */
  async claimUndispatched(requestIds: string[]): Promise<Set<string>> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>`
      UPDATE gateway_requests
         SET status = 'FAILED', error_code = COALESCE(error_code, ${ABANDONED}),
             completed_at = COALESCE(completed_at, ${this.clock.now()})
       WHERE id = ANY(${requestIds}) AND dispatched_at IS NULL
         AND (status = 'PENDING' OR error_code = ${ABANDONED})
      RETURNING id`;
    return new Set(rows.map((row) => row.id));
  }

  /** Written before settlement, so an unconfirmed settlement can be repeated from this row. */
  async finished(requestId: string, result: RequestResult): Promise<void> {
    const { client } = this.prisma;
    await client.$transaction([
      client.gatewayAttempt.createMany({
        data: result.attempts.map((attempt, sequence) => ({
          requestId,
          sequence,
          routeId: attempt.routeId,
          providerId: attempt.providerId,
          upstreamModel: attempt.upstreamModel,
          costVersionId: attempt.costVersionId,
          startedAt: new Date(attempt.startedAt),
          firstByteMs: attempt.firstByteMs,
          totalMs: attempt.totalMs,
          result: attempt.result,
          reachedProvider: attempt.reachedProvider,
          usage: attempt.usage ? { ...attempt.usage } : Prisma.DbNull,
          errorCode: result.notes.get(attempt)?.errorCode ?? null,
          errorDetail: result.notes.get(attempt)?.errorDetail?.slice(0, 500) ?? null,
          supplierCost: result.notes.get(attempt)?.supplierCost ?? null,
          supplyAccountId: attempt.supplyAccountId ?? null,
          poolId: result.notes.get(attempt)?.poolId ?? null,
          costBasis: attempt.costBasis ?? 'METERED',
          capacityReservationId: attempt.capacityReservationId ?? null,
          failureClass: attempt.failureClass ?? null,
          // A metered attempt has a cost version to look these up; fixed capacity has no other record.
          ...(attempt.costBasis === 'FIXED_CAPACITY'
            ? {
                incrementalUnitCosts: storedUnitCosts(attempt.landedUnitCosts),
                planningUnitCosts: storedUnitCosts(attempt.planningUnitCosts ?? null),
                costRateId: attempt.costRateId ?? null,
                ...(attempt.overage ? { overage: storedOverage(attempt.overage) } : {}),
              }
            : {}),
        })),
      }),
      client.gatewayRequest.update({
        where: { id: requestId },
        data: {
          status: result.status,
          reservationId: result.reservationId,
          settlement: 'HELD',
          errorCode: result.errorCode,
          finishReason: result.finishReason,
          inputTokens: result.usage.inputTokens,
          cachedInputTokens: result.usage.cachedInputTokens,
          cacheWriteTokens: result.usage.cacheWriteTokens,
          outputTokens: result.usage.outputTokens,
          reasoningTokens: result.usage.reasoningTokens,
          images: result.usage.images,
          audioSeconds: result.usage.audioSeconds,
          videoSeconds: result.usage.videoSeconds,
          usageSource: result.usage.source,
          firstContentMs: result.firstContentMs,
          totalMs: result.totalMs,
          completedAt: this.clock.now(),
        },
      }),
    ]);
  }

  /**
   * Closes requests whose process died: nobody else will. One that was never dispatched has failed
   * and cost nothing. About a dispatched one it is unknown what was delivered and used, and that
   * is what the record says; it has no completion time either. Billing decides about the hold; if the process lives after all, its
   * own `finished` replaces this with the truth.
   */
  async closeInterrupted(createdBefore: Date): Promise<{ id: string; status: string }[]> {
    return this.prisma.client.$queryRaw<{ id: string; status: string }[]>`
      UPDATE gateway_requests
         SET status = (CASE WHEN dispatched_at IS NULL THEN 'FAILED' ELSE 'INTERRUPTED' END)
                        ::gateway_request_status,
             settlement = (CASE WHEN dispatched_at IS NULL THEN settlement::text ELSE 'UNKNOWN' END)
                            ::gateway_settlement_state,
             error_code = CASE WHEN dispatched_at IS NULL THEN ${ABANDONED} ELSE ${INTERRUPTED} END,
             usage_source = CASE WHEN dispatched_at IS NULL THEN usage_source ELSE 'unknown' END,
             completed_at = CASE WHEN dispatched_at IS NULL THEN ${this.clock.now()}::timestamptz END
       WHERE status = 'PENDING' AND COALESCE(dispatched_at, created_at) < ${createdBefore}
      RETURNING id, status::text AS status`;
  }

  /** `result` null = the hold was released. */
  async settlementConfirmed(requestId: string, result: Settlement | null): Promise<void> {
    // Neither charged nor given back: billing has parked the hold until someone decides.
    const parked =
      result?.reconciliation === 'pending' && result.charged === 0n && result.released === 0n;
    await this.prisma.client.gatewayRequest.update({
      where: { id: requestId },
      data: {
        settlement: result ? 'SETTLED' : 'RELEASED',
        charged: result === null ? 0n : parked ? null : result.charged,
      },
    });
  }
}
