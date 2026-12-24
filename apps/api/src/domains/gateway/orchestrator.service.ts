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
  ROUTE_REFUSAL_REASONS,
} from '@muxai/contracts';
import type {
  AccessPort,
  Authorization,
  BillingPort,
  CanonicalChatRequest,
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResult,
  CanonicalMediaRequest,
  CanonicalMediaResult,
  CanonicalStreamEvent,
  FinishReason,
  Funding,
  ListedModel,
  NanoUsd,
  NormalizedUsage,
  Principal,
  RateLimitDecision,
  RouteAttempt,
  RoutingCandidateDto,
  Settlement,
  SettleInput,
  SupplySurface,
  UsageEstimate,
} from '@muxai/contracts';
import { supplierCost } from '@muxai/billing';
import {
  approximateInputTokens,
  assertMediaSupported,
  billingToGatewayError,
  embeddingInputTokens,
  estimatedUsage,
  estimateInputTokens,
  estimateMedia,
  executeChat,
  executeEmbedding,
  executeMedia,
  fallbackMediaUsage,
  ignoredByRoute,
  mediaCapability,
  missingCapability,
  requiredCapabilities,
  TokenCounter,
  type AdapterRegistry,
  type CapabilityName,
  type ExecuteOptions,
  type Execution,
  type GatewayEvent,
  type MediaEvent,
  type RouteCandidate,
} from '@muxai/gateway';
import { describeError } from '../../common/logging/redact.ts';
import { ADAPTERS } from './adapters.provider.ts';
import { CatalogService, type CatalogModel, type CatalogRoute } from './catalog.service.ts';
import { IdempotencyService, type IdempotencyKey } from './idempotency.service.ts';
import { RateLimitService } from './limits/rate-limit.service.ts';
import {
  RequestLogService,
  type AttemptNote,
  type RequestDescription,
} from './request-log.service.ts';
import { RouteStateService } from './state/route-state.service.ts';
import { describeSource, SupplyAttemptsService } from './supply/supply-attempts.service.ts';
import { RoutingDecisionsService } from './supply/routing-decisions.service.ts';
import {
  appliedPolicies,
  candidate,
  SupplyPlannerService,
  type PlanInput,
  type RoutePlan,
  type Verdict,
} from './supply/supply-planner.service.ts';
import { SupplySourcesService, type ExpandedRoutes } from './supply/supply-sources.service.ts';

/** Output bound for models whose maximum is not configured. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
const KIND_NAME: Record<CatalogModel['kind'], string> = {
  CHAT: 'chat',
  EMBEDDING: 'embeddings',
  IMAGE: 'image',
  AUDIO: 'audio',
  VIDEO: 'video',
};
const MEDIA_KIND = {
  image: 'IMAGE',
  speech: 'AUDIO',
  transcription: 'AUDIO',
  video: 'VIDEO',
} as const satisfies Record<CanonicalMediaRequest['type'], CatalogModel['kind']>;
/** Models checked side by side for a list: it must not take the connections of the requests. */
const LISTED_AT_ONCE = 4;
/** Refusals that waiting does not change: agreement, dedication or pool membership. */
const NOT_PERMITTED: readonly Verdict['reason'][] = [
  'agreement_scope',
  'data_requirements',
  'not_dedicated_to_workspace',
  'pool_workspace',
];
const SETTLE_RETRY_DELAYS_MS = [100, 400];

export interface CallDescription {
  principal: Principal;
  requestId: string;
  funding: Funding;
  surface: RequestDescription['surface'];
  dialect: RequestDescription['dialect'];
  /** Aborts when the caller has gone away. */
  signal?: AbortSignal;
  idempotency?: IdempotencyKey;
}

export interface ChatRun extends CallDescription {
  request: CanonicalChatRequest;
  /**
   * Whether the caller receives content as it is produced. When false (a non-streaming HTTP
   * response), an upstream failure half-way delivers nothing, so nothing is charged for it.
   */
  deliversPartialContent: boolean;
  /** Called before the `start` event with parameters the serving route does not support. */
  onIgnored?: (parameters: string[]) => void;
}

/** What differs between chat, embeddings and media; the charging sequence is the same. */
interface Plan extends CallDescription {
  model: CatalogModel;
  required: CapabilityName[];
  estimate: UsageEstimate;
  /** Size the context window has to hold. */
  contextTokens: number;
  stream: boolean;
  deliversPartialContent: boolean;
  execute: (options: ExecuteOptions) => Execution<GatewayEvent>;
  /** Stands in for usage the provider never reported. */
  fallbackUsage: (outputTokens: number) => NormalizedUsage;
  onStart?: (route: CatalogRoute) => void;
}

@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger('Gateway');

  constructor(
    @Inject(ACCESS_PORT) private readonly access: AccessPort,
    @Inject(BILLING_PORT) private readonly billing: BillingPort,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    private readonly catalog: CatalogService,
    private readonly requests: RequestLogService,
    private readonly rateLimits: RateLimitService,
    private readonly state: RouteStateService,
    private readonly sources: SupplySourcesService,
    private readonly planner: SupplyPlannerService,
    private readonly decisions: RoutingDecisionsService,
    private readonly supplyAttempts: SupplyAttemptsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async estimate(
    request: CanonicalChatRequest,
    principal: Principal,
    funding: Funding,
  ): Promise<NanoUsd> {
    const { model, estimate } = await this.prepareChat(request, principal, 'openai_chat');
    try {
      return await this.billing.estimateCost({ principal, funding, modelId: model.id, estimate });
    } catch (error) {
      throw toGatewayError(error);
    }
  }

  /**
   * Throws GatewayError for every failure before the first content event. After `start`, a failure
   * is a terminal `error` event. When `signal` aborts after content, `usage` (with the charge) is
   * the last event and there is no `finish`; before content the stream just ends. `usage` and `finish`
   * are yielded only after settlement, so a caller that has seen the end of the stream can read
   * the new balance.
   */
  async *chat(run: ChatRun): AsyncGenerator<CanonicalStreamEvent, void, undefined> {
    const { request: original, onIgnored, ...call } = run;
    if (call.idempotency) await this.idempotency.refuseDuplicate(call.idempotency);
    const { request, ...prepared } = await this.prepareChat(original, run.principal, run.dialect);
    // Chat execution yields canonical events only.
    yield* this.run({
      ...call,
      ...prepared,
      stream: original.stream,
      execute: (options) => executeChat({ ...options, request }),
      fallbackUsage: (outputTokens) => estimatedUsage(request, outputTokens),
      onStart: (route) => {
        const ignored = ignoredByRoute(request, route);
        if (ignored.length > 0) onIgnored?.(ignored);
      },
    }) as AsyncGenerator<CanonicalStreamEvent, void, undefined>;
  }

  async embed(
    request: CanonicalEmbeddingRequest,
    call: CallDescription,
  ): Promise<CanonicalEmbeddingResult> {
    if (call.idempotency) await this.idempotency.refuseDuplicate(call.idempotency);
    const model = await this.resolveModel(request.model, call.principal, 'EMBEDDING');
    const required: CapabilityName[] = ['embeddings'];
    this.requireCapabilities(model, required);
    const longest = Math.max(...request.input.map((text) => embeddingInputTokens([text], false)));
    if (model.contextWindow !== null && longest > model.contextWindow) {
      throw new GatewayError(
        'invalid_request',
        `Each input may have at most ${model.contextWindow} tokens; the longest has about ${longest}.`,
        { param: 'input' },
      );
    }
    let embeddings: number[][] | null = null;
    let usage: NormalizedUsage | null = null;
    let charged: bigint | undefined;
    const events = this.run({
      ...call,
      model,
      required,
      estimate: { inputTokens: embeddingInputTokens(request.input, true), maxOutputTokens: 0 },
      contextTokens: longest,
      stream: false,
      deliversPartialContent: false,
      execute: (options) => executeEmbedding({ ...options, request }),
      fallbackUsage: () => ({
        ...emptyUsage('estimated'),
        inputTokens: embeddingInputTokens(request.input, false),
        requests: 1,
      }),
    });
    for await (const event of events) {
      if (event.type === 'embeddings') embeddings = event.embeddings;
      else if (event.type === 'usage') ({ usage, charged } = event);
      else if (event.type === 'error') throw event.error;
    }
    if (!embeddings || !usage) {
      throw cancelled();
    }
    return { embeddings, usage, ...(charged === undefined ? {} : { charged }) };
  }

  async media(
    request: CanonicalMediaRequest,
    { onProgress, ...call }: CallDescription & { onProgress?: (percent: number) => void },
  ): Promise<CanonicalMediaResult> {
    const { model, required, estimate } = await this.prepareMedia(request, call.principal);
    let result: MediaEvent['result'] | null = null;
    let usage: NormalizedUsage | null = null;
    let charged: NanoUsd | undefined;
    const events = this.run({
      ...call,
      model,
      required,
      estimate,
      contextTokens: 0,
      stream: false,
      deliversPartialContent: false,
      execute: (options) =>
        executeMedia({ ...options, request, ...(onProgress ? { onProgress } : {}) }),
      fallbackUsage: () => fallbackMediaUsage(request),
    });
    for await (const event of events) {
      if (event.type === 'media') result = event.result;
      else if (event.type === 'usage') ({ usage, charged } = event);
      else if (event.type === 'error') throw event.error;
    }
    if (!result || !usage) throw cancelled();
    return { ...result, usage, ...(charged === undefined ? {} : { charged }) };
  }

  async estimateMedia(
    request: CanonicalMediaRequest,
    principal: Principal,
    funding: Funding,
  ): Promise<NanoUsd> {
    const { model, estimate } = await this.prepareMedia(request, principal);
    try {
      return await this.billing.estimateCost({ principal, funding, modelId: model.id, estimate });
    } catch (error) {
      throw toGatewayError(error);
    }
  }

  private async prepareMedia(
    request: CanonicalMediaRequest,
    principal: Principal,
  ): Promise<Pick<Plan, 'model' | 'required' | 'estimate'>> {
    const model = await this.resolveModel(request.model, principal, MEDIA_KIND[request.type]);
    assertMediaSupported(request, model.media);
    const required = [mediaCapability(request)];
    this.requireCapabilities(model, required);
    return { model, required, estimate: estimateMedia(request) };
  }

  private async *run(plan: Plan): AsyncGenerator<GatewayEvent, void, undefined> {
    const { principal, requestId, signal, funding, surface, model, estimate } = plan;
    const startedAt = performance.now();
    const cost = { requests: 1, tokens: estimate.inputTokens + estimate.maxOutputTokens };
    const { decision, ticket } = await this.rateLimits.acquire(
      principal,
      model.id,
      cost,
      funding === 'subscription',
    );
    if (!decision.allowed) throw limitError(decision, cost.tokens);
    const releaseTokens = (): Promise<void> => this.rateLimits.reconcile(ticket, 0);

    let authorization: Authorization;
    let expanded: ExpandedRoutes;
    try {
      expanded = await this.sources.expand(model, {
        workspaceId: principal.workspaceId,
        surface: surface === 'api' || surface === 'batch' ? 'api' : 'studio',
      });
      // Without any usable route there is no point in holding the customer's credit.
      await this.requireRoute(plan, expanded);
      await this.requests.open({
        requestId,
        principal,
        modelId: model.id,
        dialect: plan.dialect,
        surface,
        funding,
        stream: plan.stream,
        idempotency: plan.idempotency,
      });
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
    } catch (error) {
      await releaseTokens();
      throw error;
    }

    // From here on the reservation must be settled or released on every path, including the
    // consumer abandoning this generator.
    let attempts: RouteAttempt[] = [];
    let attemptRoutes: Execution<GatewayEvent>['routes'] = new Map();
    let planned: RoutePlan | null = null;
    let finish: FinishReason | null = null;
    let failure: GatewayError | null = null;
    let firstContentMs: number | null = null;
    let finalized = false;
    const failures = new Map<RouteAttempt, { errorCode: string; errorDetail?: string }>();
    const output = new TokenCounter();

    const finalize = async (): Promise<{
      usage: NormalizedUsage;
      settlement: Settlement | null;
    }> => {
      finalized = true;
      const contentStarted = firstContentMs !== null;
      const reported = contentStarted || finish ? (attempts.at(-1)?.usage ?? null) : null;
      const callerLeft = finish === null && failure === null;
      let outcome: SettleInput['outcome'];
      let usage: NormalizedUsage;
      if (finish) {
        outcome = 'completed';
        usage = reported ?? plan.fallbackUsage(output.tokens);
      } else if (contentStarted && (plan.deliversPartialContent || callerLeft)) {
        outcome = 'partial';
        usage = reported ?? plan.fallbackUsage(output.tokens);
      } else {
        outcome = 'failed';
        usage = emptyUsage('unknown');
      }
      // The supplier broke off an answer that was partly delivered: the attempt on its account
      // says what the customer pays for.
      const served = attempts.at(-1);
      if (outcome !== 'failed' && served?.capacityReservationId) served.usage ??= usage;
      const notes = new Map(
        attempts.map((attempt) => [
          attempt,
          {
            ...failures.get(attempt),
            supplierCost: meter(attempt, model.routes),
            ...poolOf(attemptRoutes.get(attempt)),
          } satisfies AttemptNote,
        ]),
      );
      await this.bestEffort(requestId, 'record result', () =>
        this.requests.finished(requestId, {
          reservationId: authorization.reservationId,
          status:
            outcome === 'completed' ? 'COMPLETED' : outcome === 'partial' ? 'PARTIAL' : 'FAILED',
          errorCode: failure?.code ?? (callerLeft ? 'client_closed_request' : null),
          finishReason: finish,
          usage,
          attempts,
          notes,
          firstContentMs,
          totalMs: Math.round(performance.now() - startedAt),
        }),
      );
      const { modelPolicy, poolPolicies } = planned ?? appliedPolicies(expanded);
      await this.bestEffort(requestId, 'record the routing decision', () =>
        this.decisions.record({
          requestId,
          workspaceId: principal.workspaceId,
          modelId: model.id,
          surface,
          modelPolicy,
          poolPolicies,
          candidates: planned?.candidates ?? [],
          attempts,
          routes: attemptRoutes,
          served: finish !== null || contentStarted,
        }),
      );
      const settlement = await this.closeReservation(requestId, {
        reservationId: authorization.reservationId,
        usage,
        attempts,
        outcome,
      });
      await this.rateLimits.reconcile(
        ticket,
        usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens,
      );
      return { usage, settlement };
    };

    try {
      planned = await this.planner.plan({
        ...this.planInput(plan, expanded),
        maxLandedUnitCosts: authorization.maxLandedUnitCosts,
        unitPrices: authorization.unitPrices,
      });
      const { routes, candidateOf, candidates } = planned;
      if (routes.length === 0) throw this.noRoute(model, candidates);
      const passedOver = (route: RouteCandidate, reason: string): void => {
        const entry = candidateOf.get(route);
        const known = ROUTE_REFUSAL_REASONS.find((name) => name === reason);
        if (entry && known) entry.skipped = known;
      };
      const supply = routes.some((route) => route.source?.costBasis === 'FIXED_CAPACITY')
        ? this.supplyAttempts.execution({
            requestId,
            criteria: expanded.criteria,
            estimate,
            countedUsage: () => plan.fallbackUsage(output.tokens),
            onRefused: passedOver,
          })
        : null;
      const execution = plan.execute({
        routes,
        adapters: this.adapters,
        requestId,
        state: this.state,
        beforeDispatch: () => this.requests.dispatching(requestId, authorization.reservationId),
        ...(supply ? { supply } : {}),
        ...(signal ? { signal } : {}),
        onSkipped: passedOver,
        onAttemptFailed: (attempt, error) => {
          failures.set(attempt, {
            errorCode: error.code,
            ...(error.detail === undefined ? {} : { errorDetail: error.detail }),
          });
          const route = execution.routes.get(attempt);
          const source = route?.source?.accountId
            ? describeSource(route, attempt.capacityReservationId)
            : `route=${attempt.routeId}`;
          this.logger.warn(
            `request=${requestId} ${source} attempt ${attempt.result}: ${error.code} ${error.detail ?? ''}`.trim(),
          );
        },
      });
      attempts = execution.attempts;
      attemptRoutes = execution.routes;

      for await (const event of execution.events) {
        switch (event.type) {
          case 'start': {
            firstContentMs = Math.round(performance.now() - startedAt);
            const route = routes.find(({ routeId }) => routeId === event.routeId);
            if (route) plan.onStart?.(route);
            yield event;
            break;
          }
          case 'text_delta':
          case 'reasoning_delta':
            output.add(event.text);
            yield event;
            break;
          case 'tool_call_delta':
            output.add(`${event.name ?? ''}${event.argumentsDelta ?? ''}`);
            yield event;
            break;
          case 'embeddings':
          case 'media':
            yield event;
            break;
          case 'usage':
            break; // available on the attempt; yielded after settlement
          case 'finish': {
            finish = event.reason;
            const { usage, settlement } = await finalize();
            yield { type: 'usage', usage, ...(settlement ? { charged: settlement.charged } : {}) };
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
      // The caller aborted. What it received is settled and still reported, so that a stopped
      // answer can show its charge; there is no `finish`, because the answer has none.
      if (firstContentMs !== null) {
        const { usage, settlement } = await finalize();
        yield { type: 'usage', usage, ...(settlement ? { charged: settlement.charged } : {}) };
      }
    } catch (error) {
      failure ??= toGatewayError(error);
      if (failure.code === 'internal_error')
        this.logger.error(`request=${requestId} ${describeError(error)}`);
      throw failure;
    } finally {
      // Reached unfinalized when the caller aborted, stopped iterating, or an internal error occurred.
      if (!finalized) await finalize();
    }
  }

  private async resolveModel(
    modelId: string,
    principal: Principal,
    kind: CatalogModel['kind'],
  ): Promise<CatalogModel> {
    const model = await this.catalog.findModel(modelId);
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
    if (model.kind !== kind) {
      throw new GatewayError(
        'capability_unsupported',
        `The requested model does not support ${KIND_NAME[kind]}.`,
        { capability: KIND_NAME[kind], param: 'model' },
      );
    }
    return model;
  }

  private requireCapabilities(model: CatalogModel, required: CapabilityName[]): void {
    const missing = missingCapability(model.capabilities, required);
    if (missing) {
      throw new GatewayError(
        'capability_unsupported',
        `The requested model does not support: ${missing}.`,
        { capability: missing },
      );
    }
  }

  private async prepareChat(
    request: CanonicalChatRequest,
    principal: Principal,
    dialect: CallDescription['dialect'],
  ): Promise<
    Pick<Plan, 'model' | 'required' | 'estimate' | 'contextTokens'> & {
      request: CanonicalChatRequest;
    }
  > {
    const model = await this.resolveModel(request.model, principal, 'CHAT');
    const required = requiredCapabilities(request);
    this.requireCapabilities(model, required);

    const limit = model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const requested = request.maxOutputTokens;
    if (requested !== undefined && requested > limit) {
      throw new GatewayError(
        'invalid_request',
        `The requested model produces at most ${limit} output tokens.`,
        { param: dialect === 'openai_responses' ? 'max_output_tokens' : 'max_completion_tokens' },
      );
    }
    const prompt = approximateInputTokens(request);
    const room = model.contextWindow === null ? Infinity : model.contextWindow - prompt;
    if (room < (requested ?? 1)) {
      throw new GatewayError(
        'invalid_request',
        `The context window of this model is ${model.contextWindow} tokens; the prompt has about ${prompt}` +
          `${requested === undefined ? '' : ` and ${requested} output tokens were requested`}.`,
        { param: dialect === 'openai_responses' ? 'input' : 'messages' },
      );
    }
    // Always sent upstream: the reservation is only an upper bound if the provider is held to it.
    const maxOutputTokens = requested ?? Math.min(limit, room);
    return {
      model,
      required,
      request: { ...request, maxOutputTokens },
      contextTokens: prompt + maxOutputTokens,
      estimate: { inputTokens: estimateInputTokens(request), maxOutputTokens },
    };
  }

  private planInput(plan: Plan, expanded: ExpandedRoutes): PlanInput {
    const { required, contextTokens, estimate } = plan;
    return {
      expanded,
      required,
      contextTokens,
      estimate,
      maxLandedUnitCosts: null,
      unitPrices: null,
    };
  }

  /** Before any credit is held. The refusal is stored too: it is what an operator asks about. */
  private async requireRoute(plan: Plan, expanded: ExpandedRoutes): Promise<void> {
    const { model, requestId, principal, surface } = plan;
    const verdicts = this.planner.verdicts(this.planInput(plan, expanded));
    if (verdicts.some(({ reason }) => reason === null)) return;
    const candidates = verdicts.map((verdict: Verdict) => candidate(verdict, null));
    await this.bestEffort(requestId, 'record the routing decision', () =>
      this.decisions.record({
        requestId,
        workspaceId: principal.workspaceId,
        modelId: model.id,
        surface,
        ...appliedPolicies(expanded),
        candidates,
        attempts: [],
        routes: new Map(),
        served: false,
      }),
    );
    throw this.noRoute(model, candidates);
  }

  /**
   * The models of a list that a request of this surface would be refused for, by the check that
   * `requireRoute` makes. Nothing is recorded, held or counted. Quota is not looked at: whether
   * the engine admits a request is known only for a request.
   */
  async unavailableModels(
    models: readonly { id: string }[],
    workspaceId: string,
    surface: SupplySurface,
  ): Promise<Map<string, NonNullable<ListedModel['unavailable']>>> {
    const found = new Map<string, NonNullable<ListedModel['unavailable']>>();
    for (let i = 0; i < models.length; i += LISTED_AT_ONCE)
      await Promise.all(
        models.slice(i, i + LISTED_AT_ONCE).map(async ({ id }) => {
          const why = await this.whyUnavailable(id, workspaceId, surface);
          if (why) found.set(id, why);
        }),
      );
    return found;
  }

  private async whyUnavailable(
    modelId: string,
    workspaceId: string,
    surface: SupplySurface,
  ): Promise<ListedModel['unavailable'] | null> {
    try {
      const model = await this.catalog.findModel(modelId);
      if (!model) return 'TEMPORARILY_UNAVAILABLE'; // switched off since the list was read
      const expanded = await this.sources.expand(model, { workspaceId, surface });
      // Studio always streams a chat.
      const streams = surface === 'studio' && model.kind === 'CHAT' && model.capabilities.streaming;
      const verdicts = this.planner
        .verdicts({
          expanded,
          required: streams ? ['streaming'] : [],
          contextTokens: 0,
          estimate: { inputTokens: 0, maxOutputTokens: 0 },
          maxLandedUnitCosts: null,
          unitPrices: null,
        })
        .filter(({ reason }) => reason !== 'disabled');
      if (verdicts.some(({ reason }) => reason === null)) return null;
      const forbidden = verdicts.every(
        ({ reason, clause }) =>
          NOT_PERMITTED.includes(reason) ||
          // Without a clause the agreement was not found out to be out of force, only not read.
          (reason === 'agreement_inactive' && clause !== null),
      );
      return forbidden && verdicts.length > 0 && !expanded.profileUnreadable
        ? 'NOT_PERMITTED_HERE'
        : 'TEMPORARILY_UNAVAILABLE';
    } catch (error) {
      // A request would fail the same way; the other models of the list are not affected.
      this.logger.error(`model=${modelId} not checked for the list: ${describeError(error)}`);
      return 'TEMPORARILY_UNAVAILABLE';
    }
  }

  private noRoute(model: CatalogModel, candidates: readonly RoutingCandidateDto[]): GatewayError {
    if (candidates.some(({ reason }) => reason === 'not_configured')) {
      return new GatewayError(
        'provider_not_configured',
        'The provider for this model is not configured.',
      );
    }
    this.logger.warn(
      `model=${model.id} no eligible route: ${candidates.map(describeRefusal).join(' ') || 'none configured'}`,
    );
    return new GatewayError(
      'no_eligible_route',
      'No provider is currently available for this model.',
    );
  }

  /**
   * One settle or release per request. Both are idempotent per reservation, so repeating after a
   * transient failure is safe. If all tries fail the request row stays HELD with the usage stored,
   * and the hold is left for reconciliation: never silently dropped.
   */
  private async closeReservation(
    requestId: string,
    input: SettleInput,
  ): Promise<Settlement | null> {
    const reached = input.attempts.some((attempt) => attempt.reachedProvider);
    let settlement: Settlement | null = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (reached) settlement = await this.billing.settle(input);
        else await this.billing.release(input.reservationId, 'no provider was reached');
        break;
      } catch (error) {
        const wait = error instanceof BillingError ? undefined : SETTLE_RETRY_DELAYS_MS[attempt];
        if (wait === undefined) {
          this.logger.error(
            `request=${requestId} reservation=${input.reservationId} ${reached ? 'settlement' : 'release'} NOT CONFIRMED: ${describeError(error)}`,
          );
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    await this.bestEffort(requestId, 'record settlement', () =>
      this.requests.settlementConfirmed(requestId, settlement),
    );
    return settlement;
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
      this.logger.error(`request=${requestId} could not ${what}: ${describeError(error)}`);
    }
  }
}

const cancelled = (): GatewayError =>
  new GatewayError('upstream_error', 'The request was cancelled before it completed.');

function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof BillingError) return billingToGatewayError(error);
  return new GatewayError('internal_error', 'Internal server error.');
}

type Refusal = Extract<RateLimitDecision, { allowed: false }>;

function limitError({ allowed: _allowed, ...details }: Refusal, tokens: number): GatewayError {
  const subject = details.scope.replace('_', ' ');
  if (details.metric === 'tokens' && tokens > details.limit) {
    // No window will ever have room for it, so nothing says when to come back.
    const { resetAt: _resetAt, retryAfterSeconds: _retryAfter, ...rest } = details;
    return new GatewayError(
      'limit_exceeded',
      `This single request counts as up to ${tokens} tokens, more than the whole limit of ${details.limit} tokens per ${details.window} for this ${subject}. Waiting does not help: lower the maximum output tokens or shorten the prompt.`,
      { ...rest, retryable: false },
    );
  }
  return new GatewayError(
    'limit_exceeded',
    `Rate limit reached: ${details.limit} ${details.metric} per ${details.window} for this ${subject}.`,
    details,
  );
}

/** For the operator's log only; the customer hears nothing about sources. */
const describeRefusal = (c: RoutingCandidateDto): string =>
  `${c.routeId}${c.accountId ? `/${c.accountId}` : ''}=${c.reason}${c.clause ? `(${c.clause})` : ''}`;

const poolOf = (route: RouteCandidate | undefined): { poolId?: string } =>
  route?.source?.poolId ? { poolId: route.source.poolId } : {};

/**
 * What the attempt used up of the supplier's credit, for the balance estimate shown to operators.
 * Customer accounting never reads this. `null` = the supplier may have charged, amount unknown.
 */
function meter(attempt: RouteAttempt, routes: readonly CatalogRoute[]): bigint | null {
  // Fixed-price capacity draws on no credit balance.
  if (!attempt.reachedProvider || attempt.costBasis === 'FIXED_CAPACITY') return 0n;
  if (!attempt.usage) return attempt.result === 'rate_limited' ? 0n : null;
  const prices = routes.find((route) => route.routeId === attempt.routeId)?.supplierPrices;
  return prices ? supplierCost(attempt.usage, prices) : null;
}
