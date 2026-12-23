// The charging sequence of a gateway request (docs/planning/05-financial-rules.md §4):
// model -> access -> capabilities -> rate limits -> authorize -> route and execute -> settle once.
// The gateway passes usage and unit-cost snapshots to billing. It never computes money.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ACCESS_PORT,
  BILLING_PORT,
  BillingError,
  emptyUsage,
  GatewayError,
  RATE_LIMIT_PORT,
} from '@muxai/contracts';
import type {
  AccessPort,
  Authorization,
  BillingPort,
  CanonicalChatRequest,
  CanonicalStreamEvent,
  FinishReason,
  Funding,
  NanoUsd,
  NormalizedUsage,
  Principal,
  RateLimitPort,
  RouteAttempt,
  SettleInput,
  UsageEstimate,
} from '@muxai/contracts';
import {
  billingToGatewayError,
  estimatedUsage,
  estimateInputTokens,
  executeChat,
  missingCapability,
  requiredCapabilities,
  selectRoutes,
  TokenCounter,
  type AdapterRegistry,
  type CapabilityName,
} from '@muxai/gateway';
import { ADAPTERS } from './adapters.provider.ts';
import { CatalogService, type CatalogModel } from './catalog.service.ts';
import { RequestLogService, type RequestDescription } from './request-log.service.ts';

/** Output bound for models whose maximum is not configured. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
const SETTLE_RETRY_DELAYS_MS = [100, 400];

export interface ChatRun {
  request: CanonicalChatRequest;
  principal: Principal;
  requestId: string;
  funding: Funding;
  surface: RequestDescription['surface'];
  dialect: RequestDescription['dialect'];
  /** Aborts when the caller has gone away. */
  signal?: AbortSignal;
  /**
   * Whether the caller receives content as it is produced. When false (a non-streaming HTTP
   * response), an upstream failure half-way delivers nothing, so nothing is charged for it.
   */
  deliversPartialContent: boolean;
}

interface PreparedChat {
  model: CatalogModel;
  /** The customer's request with an explicit output bound. */
  request: CanonicalChatRequest;
  required: CapabilityName[];
  estimate: UsageEstimate;
}

@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger('Gateway');

  constructor(
    @Inject(ACCESS_PORT) private readonly access: AccessPort,
    @Inject(BILLING_PORT) private readonly billing: BillingPort,
    @Inject(RATE_LIMIT_PORT) private readonly rateLimits: RateLimitPort,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    private readonly catalog: CatalogService,
    private readonly requests: RequestLogService,
  ) {}

  async estimate(
    request: CanonicalChatRequest,
    principal: Principal,
    funding: Funding,
  ): Promise<NanoUsd> {
    const { model, estimate } = await this.prepare(request, principal);
    try {
      return await this.billing.estimateCost({ principal, funding, modelId: model.id, estimate });
    } catch (error) {
      throw toGatewayError(error);
    }
  }

  /**
   * Throws GatewayError for every failure before the first content event. After `start`, a failure
   * is a terminal `error` event. When `signal` aborts the stream just ends. `usage` and `finish` are yielded only after settlement, so a
   * caller that has seen the end of the stream can read the new balance.
   */
  async *chat(run: ChatRun): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
    const { principal, requestId, signal, funding, surface } = run;
    const startedAt = performance.now();
    const { model, request, required, estimate } = await this.prepare(run.request, principal);

    const decision = await this.rateLimits.check(principal, model.id, {
      requests: 1,
      tokens: estimate.inputTokens + estimate.maxOutputTokens,
    });
    if (!decision.allowed) {
      const { allowed: _allowed, ...details } = decision;
      throw new GatewayError(
        'limit_exceeded',
        `Rate limit reached: ${details.limit} ${details.metric} per ${details.window} for this ${details.scope.replace('_', ' ')}.`,
        details,
      );
    }
    // Without any usable route there is no point in holding the customer's credit.
    this.eligibleRoutes(model, required, null);

    await this.requests.open({
      requestId,
      principal,
      modelId: model.id,
      dialect: run.dialect,
      surface,
      funding,
      stream: run.request.stream,
    });

    let authorization: Authorization;
    try {
      authorization = await this.billing.authorize({
        principal,
        funding,
        modelId: model.id,
        requestId,
        estimate,
        surface,
      });
    } catch (error) {
      const refusal = toGatewayError(error);
      await this.bestEffort(requestId, 'record refusal', () =>
        this.requests.refused(requestId, refusal.code),
      );
      throw refusal;
    }

    // From here on the reservation must be settled or released on every path, including the
    // consumer abandoning this generator.
    let attempts: RouteAttempt[] = [];
    let finish: FinishReason | null = null;
    let failure: GatewayError | null = null;
    let firstContentMs: number | null = null;
    let finalized = false;
    const output = new TokenCounter();

    const finalize = async (): Promise<NormalizedUsage> => {
      finalized = true;
      const contentStarted = firstContentMs !== null;
      const reported = contentStarted || finish ? (attempts.at(-1)?.usage ?? null) : null;
      const callerLeft = finish === null && failure === null;
      let outcome: SettleInput['outcome'];
      let usage: NormalizedUsage;
      if (finish) {
        outcome = 'completed';
        usage = reported ?? estimatedUsage(request, output.tokens);
      } else if (contentStarted && (run.deliversPartialContent || callerLeft)) {
        outcome = 'partial';
        usage = reported ?? estimatedUsage(request, output.tokens);
      } else {
        outcome = 'failed';
        usage = emptyUsage('unknown');
      }
      await this.bestEffort(requestId, 'record result', () =>
        this.requests.finished(requestId, {
          reservationId: authorization.reservationId,
          status:
            outcome === 'completed' ? 'COMPLETED' : outcome === 'partial' ? 'PARTIAL' : 'FAILED',
          errorCode: failure?.code ?? (callerLeft ? 'client_closed_request' : null),
          finishReason: finish,
          usage,
          attempts,
          firstContentMs,
          totalMs: Math.round(performance.now() - startedAt),
        }),
      );
      await this.closeReservation(requestId, {
        reservationId: authorization.reservationId,
        usage,
        attempts,
        outcome,
      });
      return usage;
    };

    try {
      const routes = this.eligibleRoutes(model, required, authorization.maxLandedUnitCosts);
      await this.requests.dispatching(requestId, authorization.reservationId);
      const execution = executeChat({
        routes,
        adapters: this.adapters,
        request,
        requestId,
        ...(signal ? { signal } : {}),
        onAttemptFailed: (attempt, error) =>
          this.logger.warn(
            `request=${requestId} route=${attempt.routeId} attempt ${attempt.result}: ${error.code} ${error.detail ?? ''}`.trim(),
          ),
      });
      attempts = execution.attempts;

      for await (const event of execution.events) {
        switch (event.type) {
          case 'start':
            firstContentMs = Math.round(performance.now() - startedAt);
            yield event;
            break;
          case 'text_delta':
          case 'reasoning_delta':
            output.add(event.text);
            yield event;
            break;
          case 'tool_call_delta':
            output.add(`${event.name ?? ''}${event.argumentsDelta ?? ''}`);
            yield event;
            break;
          case 'usage':
            break; // available on the attempt; yielded after settlement
          case 'finish': {
            finish = event.reason;
            const usage = await finalize();
            yield { type: 'usage', usage };
            yield event;
            return;
          }
          case 'error':
            failure = event.error;
            await finalize();
            if (firstContentMs === null) throw failure;
            yield event;
            return;
        }
      }
    } catch (error) {
      failure ??= toGatewayError(error);
      if (failure.code === 'internal_error')
        this.logger.error(`request=${requestId} ${describe(error)}`);
      throw failure;
    } finally {
      // Reached unfinalized when the caller aborted, stopped iterating, or an internal error occurred.
      if (!finalized) await finalize();
    }
  }

  private async prepare(
    request: CanonicalChatRequest,
    principal: Principal,
  ): Promise<PreparedChat> {
    const model = await this.catalog.findModel(request.model);
    if (!model) {
      throw new GatewayError(
        'model_not_found',
        'The requested model does not exist or is not available.',
        { param: 'model' },
      );
    }
    const { allowedModels } = await this.access.getModelAccess(principal);
    if (allowedModels && !allowedModels.includes(model.id)) {
      throw new GatewayError(
        'permission_denied',
        'This credential is not allowed to use the requested model.',
        { param: 'model' },
      );
    }
    if (model.kind !== 'CHAT') {
      throw new GatewayError(
        'capability_unsupported',
        'The requested model does not support chat completions.',
        {
          capability: 'chat',
          param: 'model',
        },
      );
    }
    const required = requiredCapabilities(request);
    const missing = missingCapability(model.capabilities, required);
    if (missing) {
      throw new GatewayError(
        'capability_unsupported',
        `The requested model does not support: ${missing}.`,
        {
          capability: missing,
        },
      );
    }
    const limit = model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const requested = request.maxOutputTokens;
    if (requested !== undefined && requested > limit) {
      throw new GatewayError(
        'invalid_request',
        `The requested model produces at most ${limit} output tokens.`,
        {
          param: 'max_completion_tokens',
        },
      );
    }
    // Always sent upstream: the reservation is only an upper bound if the provider is held to it.
    const maxOutputTokens = requested ?? limit;
    return {
      model,
      request: { ...request, maxOutputTokens },
      required,
      estimate: { inputTokens: estimateInputTokens(request), maxOutputTokens },
    };
  }

  private eligibleRoutes(
    model: CatalogModel,
    required: CapabilityName[],
    maxLandedUnitCosts: Authorization['maxLandedUnitCosts'],
  ): CatalogModel['routes'] {
    const { eligible, rejected } = selectRoutes(model.routes, {
      adapters: this.adapters,
      required,
      maxLandedUnitCosts,
    });
    if (eligible.length > 0) return eligible;
    this.logger.warn(
      `model=${model.id} no eligible route: ${rejected.map((r) => `${r.routeId}=${r.reason}`).join(' ') || 'none configured'}`,
    );
    throw new GatewayError(
      'no_eligible_route',
      'No provider is currently available for this model.',
    );
  }

  /**
   * One settle or release per request. Both are idempotent per reservation, so repeating after a
   * transient failure is safe. If all tries fail the request row stays HELD with the usage stored,
   * and the hold is left for reconciliation: never silently dropped.
   */
  private async closeReservation(requestId: string, input: SettleInput): Promise<void> {
    const reached = input.attempts.some((attempt) => attempt.reachedProvider);
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (reached) await this.billing.settle(input);
        else await this.billing.release(input.reservationId, 'no provider was reached');
        break;
      } catch (error) {
        const wait = error instanceof BillingError ? undefined : SETTLE_RETRY_DELAYS_MS[attempt];
        if (wait === undefined) {
          this.logger.error(
            `request=${requestId} reservation=${input.reservationId} ${reached ? 'settlement' : 'release'} NOT CONFIRMED: ${describe(error)}`,
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    await this.bestEffort(requestId, 'record settlement', () =>
      this.requests.settlementConfirmed(requestId, reached ? 'SETTLED' : 'RELEASED'),
    );
  }

  /** Bookkeeping must not prevent settlement or change the customer's result. */
  private async bestEffort(
    requestId: string,
    what: string,
    action: () => Promise<void>,
  ): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.logger.error(`request=${requestId} could not ${what}: ${describe(error)}`);
    }
  }
}

function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof BillingError) return billingToGatewayError(error);
  return new GatewayError('internal_error', 'Internal server error.');
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
}
