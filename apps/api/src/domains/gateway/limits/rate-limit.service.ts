import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, ENTITLEMENT_PORT, GatewayError, principalActor } from '@muxai/contracts';
import type {
  Clock,
  EntitlementPort,
  LimitStatusDto,
  PlanRateLimit,
  Principal,
  RateLimitDecision,
  RateLimitPort,
  RateLimitScope,
  RateLimitWindow,
} from '@muxai/contracts';
import type { GatewayRateLimitRule } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ConfigVersionService } from '../state/config-version.service.ts';
import { GatewayRedis } from '../state/gateway-redis.ts';
import { WINDOWS } from './windows.ts';

const RULE_CACHE_MS = 5_000;
const RULE_CACHE_ENTRIES = 10_000;

type Metric = 'requests' | 'tokens';

interface Counter {
  key: string;
  scope: RateLimitScope;
  targetId: string | null;
  window: RateLimitWindow;
  metric: Metric;
  limit: number;
}

/** What `acquire` counted, so that estimated tokens can be replaced by the real number. */
export interface LimitTicket {
  counters: { key: string; bucketMs: number }[];
  countedAt: number;
  tokens: number;
}
export type AcquireResult = { decision: RateLimitDecision; ticket: LimitTicket | null };

// Every counter is one hash: bucket number -> amount. All counters are checked before any is
// changed, so a refusal leaves nothing behind and parallel requests cannot pass the limit together.
// Reported is a limit the request can never fit if there is one, else the one that frees up last.
// ARGV: now, then for each key: limit, amount, bucket ms, window ms.
const ACQUIRE = `
local now = tonumber(ARGV[1])
local denied, never = nil, nil
local expired = {}
for i = 1, #KEYS do
  local limit, amount = tonumber(ARGV[i * 4 - 2]), tonumber(ARGV[i * 4 - 1])
  local bucket, size = tonumber(ARGV[i * 4]), tonumber(ARGV[i * 4 + 1])
  local raw = redis.call('HGETALL', KEYS[i])
  local live, sum = {}, 0
  for j = 1, #raw, 2 do
    local freeAt = (tonumber(raw[j]) + 1) * bucket + size
    if freeAt <= now then
      expired[#expired + 1] = { KEYS[i], raw[j] }
    else
      local n = tonumber(raw[j + 1])
      sum = sum + n
      live[#live + 1] = { freeAt, n }
    end
  end
  if sum + amount > limit then
    table.sort(live, function(a, b) return a[1] < b[1] end)
    local left, resetAt = sum, now + size
    for _, entry in ipairs(live) do
      left = left - entry[2]
      resetAt = entry[1]
      if left + amount <= limit then break end
    end
    if amount > limit then
      if not never or limit < never[4] then never = { i, sum, resetAt, limit } end
    elseif not denied or resetAt > denied[3] then
      denied = { i, sum, resetAt }
    end
  end
end
denied = never or denied
if denied then
  return { denied[1], string.format('%.0f', denied[2]), string.format('%.0f', denied[3]) }
end
for _, entry in ipairs(expired) do redis.call('HDEL', entry[1], entry[2]) end
for i = 1, #KEYS do
  local bucket, size = tonumber(ARGV[i * 4]), tonumber(ARGV[i * 4 + 1])
  redis.call('HINCRBY', KEYS[i], string.format('%.0f', math.floor(now / bucket)), ARGV[i * 4 - 1])
  redis.call('PEXPIRE', KEYS[i], string.format('%.0f', size + bucket))
end
return { 0 }
`;

/** ARGV: counted at, delta, then the bucket size of each key. */
const ADJUST = `
local at, delta = tonumber(ARGV[1]), tonumber(ARGV[2])
for i = 1, #KEYS do
  local field = string.format('%.0f', math.floor(at / tonumber(ARGV[i + 2])))
  local value = redis.call('HGET', KEYS[i], field)
  if value then
    local change = math.max(delta, -tonumber(value))
    redis.call('HINCRBY', KEYS[i], field, string.format('%.0f', change))
  end
end
return 1
`;

/** ARGV: now, then bucket ms and window ms of each key. Returns the sum and the next release. */
const READ = `
local now = tonumber(ARGV[1])
local out = {}
for i = 1, #KEYS do
  local bucket, size = tonumber(ARGV[i * 2]), tonumber(ARGV[i * 2 + 1])
  local raw = redis.call('HGETALL', KEYS[i])
  local sum, first = 0, 0
  for j = 1, #raw, 2 do
    local freeAt = (tonumber(raw[j]) + 1) * bucket + size
    local n = tonumber(raw[j + 1])
    if freeAt > now and n > 0 then
      sum = sum + n
      if first == 0 or freeAt < first then first = freeAt end
    end
  end
  out[i] = { string.format('%.0f', sum), string.format('%.0f', first) }
end
return out
`;

/**
 * Request and token limits. Counters live in Redis and are shared by every process; when they
 * cannot be read, a request that has a limit is refused with 503 instead of passing unchecked.
 */
@Injectable()
export class RateLimitService implements RateLimitPort {
  private readonly logger = new Logger('RateLimits');
  private readonly cache = new Map<
    string,
    { version: string; until: number; rules: Promise<GatewayRateLimitRule[]> }
  >();
  private warnedAboutPlans = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: GatewayRedis,
    private readonly config: ConfigVersionService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENTITLEMENT_PORT) private readonly entitlements: EntitlementPort,
  ) {}

  async check(
    principal: Principal,
    modelId: string,
    cost: { requests: number; tokens: number },
  ): Promise<RateLimitDecision> {
    return (await this.acquire(principal, modelId, cost, principal.kind === 'session')).decision;
  }

  /** `withPlan`: also apply the limits of the caller's subscription plan. */
  async acquire(
    principal: Principal,
    modelId: string,
    cost: { requests: number; tokens: number },
    withPlan: boolean,
  ): Promise<AcquireResult> {
    const counters = await this.countersFor(principal, [modelId], withPlan);
    if (counters.length === 0) return { decision: { allowed: true }, ticket: null };
    const now = this.clock.now().getTime();
    const reply = (await this.runOrRefuse(
      ACQUIRE,
      counters.map((counter) => counter.key),
      [
        now,
        ...counters.flatMap((counter) => [
          counter.limit,
          cost[counter.metric],
          WINDOWS[counter.window].bucketMs,
          WINDOWS[counter.window].sizeMs,
        ]),
      ],
    )) as [number, string?, string?];
    const refused = counters[reply[0] - 1];
    if (refused) {
      const resetAt = Number(reply[2]);
      return {
        decision: {
          allowed: false,
          scope: refused.scope,
          window: refused.window,
          metric: refused.metric,
          current: Number(reply[1]),
          limit: refused.limit,
          resetAt: new Date(resetAt).toISOString(),
          retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1_000)),
        },
        ticket: null,
      };
    }
    return {
      decision: { allowed: true },
      ticket: {
        countedAt: now,
        tokens: cost.tokens,
        counters: counters
          .filter((counter) => counter.metric === 'tokens')
          .map(({ key, window }) => ({ key, bucketMs: WINDOWS[window].bucketMs })),
      },
    };
  }

  /** Replaces the estimate by the tokens really used. A failure leaves the higher estimate. */
  async reconcile(ticket: LimitTicket | null, actualTokens: number): Promise<void> {
    if (!ticket || ticket.counters.length === 0 || ticket.tokens === actualTokens) return;
    await this.redis
      .run(
        ADJUST,
        ticket.counters.map((counter) => counter.key),
        [
          ticket.countedAt,
          actualTokens - ticket.tokens,
          ...ticket.counters.map((counter) => counter.bucketMs),
        ],
      )
      .catch(() => undefined);
  }

  /** Current usage of every limit that applies to this principal. */
  async status(principal: Principal, modelIds: string[]): Promise<LimitStatusDto[]> {
    const counters = await this.countersFor(principal, modelIds, principal.kind === 'session');
    if (counters.length === 0) return [];
    const rows = (await this.runOrRefuse(
      READ,
      counters.map((counter) => counter.key),
      [
        this.clock.now().getTime(),
        ...counters.flatMap(({ window }) => [WINDOWS[window].bucketMs, WINDOWS[window].sizeMs]),
      ],
    )) as [string, string][];
    return counters.map(({ scope, targetId, window, metric, limit }, i) => {
      const [sum = '0', first = '0'] = rows[i] ?? [];
      const current = Number(sum);
      const percent = Math.floor((current * 100) / limit);
      return {
        scope,
        targetId,
        window,
        metric,
        current,
        limit,
        remaining: Math.max(0, limit - current),
        percent,
        warning: percent >= 100 ? 100 : percent >= 90 ? 90 : percent >= 70 ? 70 : null,
        resetAt: first === '0' ? null : new Date(Number(first)).toISOString(),
      };
    });
  }

  /** Called after an edit; other processes notice within about a second. */
  async rulesChanged(): Promise<void> {
    this.cache.clear();
    await this.config.changed();
  }

  /** Forgets what this process has cached. */
  invalidate(): void {
    this.cache.clear();
  }

  private async runOrRefuse(
    script: string,
    keys: string[],
    args: (string | number)[],
  ): Promise<unknown> {
    try {
      return await this.redis.run(script, keys, args);
    } catch {
      throw new GatewayError(
        'service_unavailable',
        'Usage limits cannot be verified right now. Please retry shortly.',
        { retryAfterSeconds: 5 },
      );
    }
  }

  private async countersFor(
    principal: Principal,
    modelIds: string[],
    withPlan: boolean,
  ): Promise<Counter[]> {
    const { workspaceId } = principal;
    const { userId, apiKeyId } = principalActor(principal);
    const counters = new Map<string, Counter>();
    const add = (
      scope: RateLimitScope,
      subject: string,
      targetId: string | null,
      rule: {
        window: string;
        maxRequests: bigint | number | null;
        maxTokens: bigint | number | null;
      },
    ): void => {
      const window = rule.window as RateLimitWindow;
      for (const [metric, value] of [
        ['requests', rule.maxRequests],
        ['tokens', rule.maxTokens],
      ] as const) {
        if (value === null) continue;
        const limit = Number(value);
        const key = `gw:rl:${subject}:${window}:${metric}`;
        const existing = counters.get(key);
        // Several rules on one subject share its counter; the strictest decides.
        if (existing) existing.limit = Math.min(existing.limit, limit);
        else counters.set(key, { key, scope, targetId, window, metric, limit });
      }
    };

    for (const rule of await this.rules(workspaceId)) {
      const applies = (id: string | null): id is string =>
        id !== null && (rule.targetId === null || rule.targetId === id);
      switch (rule.scope) {
        case 'WORKSPACE':
          add('workspace', `w:${workspaceId}`, null, rule);
          break;
        case 'MEMBER':
          if (applies(userId)) add('member', `m:${workspaceId}:${userId}`, userId, rule);
          break;
        case 'API_KEY':
          if (applies(apiKeyId)) add('api_key', `k:${apiKeyId}`, apiKeyId, rule);
          break;
        case 'MODEL':
          for (const modelId of modelIds.filter(applies)) {
            add('model', `o:${workspaceId}:${modelId}`, modelId, rule);
          }
          break;
      }
    }
    if (withPlan) {
      const plan = await this.planLimits(principal);
      for (const limit of plan?.limits ?? []) add('plan', `p:${plan?.seatId}`, null, limit);
    }
    return [...counters.values()];
  }

  private async planLimits(
    principal: Principal,
  ): Promise<{ seatId: string; limits: PlanRateLimit[] } | null> {
    try {
      const allowance = await this.entitlements.getAllowance(principal);
      return allowance ? { seatId: allowance.seatId, limits: allowance.rateLimits } : null;
    } catch (error) {
      // Only the placeholder of the port is tolerated; a real failure must not lift a limit.
      if (!(error instanceof Error) || !/is not implemented yet/.test(error.message)) throw error;
      if (!this.warnedAboutPlans)
        this.logger.warn('plan limits are not enforced: EntitlementPort is a placeholder');
      this.warnedAboutPlans = true;
      return null;
    }
  }

  private async rules(workspaceId: string): Promise<GatewayRateLimitRule[]> {
    const version = await this.config.current();
    const cached = this.cache.get(workspaceId);
    if (cached?.version === version && cached.until > performance.now()) return cached.rules;
    if (this.cache.size >= RULE_CACHE_ENTRIES) this.cache.clear();
    const rules = this.prisma.client.gatewayRateLimitRule.findMany({
      where: { enabled: true, OR: [{ workspaceId }, { workspaceId: null }] },
    });
    const entry = {
      version,
      until: performance.now() + RULE_CACHE_MS,
      rules: Promise.resolve(rules),
    };
    this.cache.set(workspaceId, entry);
    entry.rules.catch(() => {
      if (this.cache.get(workspaceId) === entry) this.cache.delete(workspaceId);
    });
    return entry.rules;
  }
}
