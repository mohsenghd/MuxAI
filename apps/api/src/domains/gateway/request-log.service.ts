import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, GatewayError, principalActor } from '@muxai/contracts';
import type {
  AuthorizeInput,
  Clock,
  Funding,
  NormalizedUsage,
  Principal,
  RouteAttempt,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../common/prisma.service.ts';

export interface RequestDescription {
  requestId: string;
  principal: Principal;
  modelId: string;
  dialect: 'openai_chat' | 'openai_embeddings' | 'anthropic_messages' | 'internal';
  surface: NonNullable<AuthorizeInput['surface']>;
  funding: Funding;
  stream: boolean;
}

/** Operator-side facts about an attempt that billing does not receive. */
export interface AttemptNote {
  errorCode?: string;
  /** Sanitized by the adapter. */
  errorDetail?: string;
  /** nUSD at supplier prices; null = could not be metered. */
  supplierCost: bigint | null;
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

/**
 * Operational record of each request: identifiers, timings, token counts. Prompts, responses and
 * tool data never reach this service.
 */
@Injectable()
export class RequestLogService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** The primary key makes a request ID single-use: a repeat cannot execute twice. */
  async open(input: RequestDescription): Promise<void> {
    const actor = principalActor(input.principal);
    try {
      await this.prisma.client.gatewayRequest.create({
        data: {
          id: input.requestId,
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
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new GatewayError('invalid_request', 'This request ID has already been used.');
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

  /** Must complete before the first upstream call: `dispatchedAt` NULL proves none was made. */
  async dispatching(requestId: string, reservationId: string): Promise<void> {
    await this.prisma.client.gatewayRequest.update({
      where: { id: requestId },
      data: { reservationId, settlement: 'HELD', dispatchedAt: this.clock.now() },
    });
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
          usageSource: result.usage.source,
          firstContentMs: result.firstContentMs,
          totalMs: result.totalMs,
          completedAt: this.clock.now(),
        },
      }),
    ]);
  }

  async settlementConfirmed(requestId: string, settlement: 'SETTLED' | 'RELEASED'): Promise<void> {
    await this.prisma.client.gatewayRequest.update({
      where: { id: requestId },
      data: { settlement },
    });
  }
}
