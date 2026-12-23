import { Inject, Injectable } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type { Clock } from '@muxai/contracts';
import { BREAKER, EMPTY_SNAPSHOT, MemoryRouteStateStore } from '@muxai/gateway';
import type { RouteLease, RouteOutcome, RouteSnapshot, RouteStateStore } from '@muxai/gateway';
import { GatewayRedis } from './gateway-redis.ts';

/** Longer than the longest cooldown and the longest allowed attempt. */
const KEY_TTL_MS = 3_900_000;

// Hash fields: c consecutive failures, ou open until, n times opened, pu probe until, lu rate-limited
// until, lat latency, s<minute>/f<minute> samples and failures. Epoch milliseconds are formatted
// explicitly because Lua 5.1 would write them in scientific notation.
const HELPERS = `
local function int(v) return string.format('%.0f', v) end
local function load(key)
  local raw = redis.call('HGETALL', key)
  local h = {}
  for i = 1, #raw, 2 do h[raw[i]] = raw[i + 1] end
  return h
end
local function num(h, f) return tonumber(h[f] or '0') end
local function totals(key, h, minute, window, clean)
  local s, f = 0, 0
  for field, value in pairs(h) do
    local m = string.match(field, '^[sf](%d+)$')
    if m then
      if tonumber(m) <= minute - window then
        if clean then redis.call('HDEL', key, field) end
      elseif string.sub(field, 1, 1) == 's' then s = s + tonumber(value)
      else f = f + tonumber(value) end
    end
  end
  return s, f
end
`;

const ACQUIRE = `${HELPERS}
local now, lease, max, ttl, probe, keyTtl = tonumber(ARGV[1]), ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local h = load(KEYS[1])
local open = num(h, 'ou')
if open > now or num(h, 'lu') > now then return 'paused' end
if open > 0 and num(h, 'pu') > now then return 'paused' end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', int(now))
if max >= 0 and redis.call('ZCARD', KEYS[2]) >= max then return 'capacity' end
if open > 0 then
  redis.call('HSET', KEYS[1], 'pu', int(now + probe))
  redis.call('PEXPIRE', KEYS[1], int(keyTtl))
end
redis.call('ZADD', KEYS[2], int(now + ttl), lease)
redis.call('PEXPIRE', KEYS[2], int(keyTtl))
return 'admitted'
`;

const RELEASE = `${HELPERS}
local now, lease, kind, value = tonumber(ARGV[1]), ARGV[2], ARGV[3], tonumber(ARGV[4])
local maxRun, minSamples, ratio, window, cooldown, maxCooldown, keyTtl = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10]), tonumber(ARGV[11])
redis.call('ZREM', KEYS[2], lease)
local h = load(KEYS[1])
local minute = math.floor(now / 60000)
local open = num(h, 'ou')
local half = open > 0 and open <= now
if half then redis.call('HDEL', KEYS[1], 'pu') end
if kind == 'rate_limited' then
  if now + value > num(h, 'lu') then redis.call('HSET', KEYS[1], 'lu', int(now + value)) end
elseif kind == 'success' then
  local latency = value
  if h['lat'] then latency = math.floor((num(h, 'lat') * 4 + value) / 5) end
  redis.call('HSET', KEYS[1], 'lat', int(latency))
  redis.call('HDEL', KEYS[1], 'c')
  if half then
    redis.call('HDEL', KEYS[1], 'ou', 'n')
    for field in pairs(h) do
      if string.match(field, '^[sf]%d+$') then redis.call('HDEL', KEYS[1], field) end
    end
  end
  redis.call('HINCRBY', KEYS[1], 's' .. int(minute), 1)
elseif kind == 'failure' then
  local run = redis.call('HINCRBY', KEYS[1], 'c', 1)
  redis.call('HINCRBY', KEYS[1], 's' .. int(minute), 1)
  redis.call('HINCRBY', KEYS[1], 'f' .. int(minute), 1)
  local samples, failures = totals(KEYS[1], load(KEYS[1]), minute, window, true)
  local trip = run >= maxRun or (samples >= minSamples and failures * 100 >= samples * ratio)
  if half or (open == 0 and trip) then
    local opens = num(h, 'n')
    redis.call('HSET', KEYS[1], 'ou', int(now + math.min(cooldown * 2 ^ opens, maxCooldown)), 'n', int(opens + 1))
  end
end
redis.call('PEXPIRE', KEYS[1], int(keyTtl))
return 1
`;

const SNAPSHOT = `${HELPERS}
local now, window = tonumber(ARGV[1]), tonumber(ARGV[2])
local minute = math.floor(now / 60000)
local out = {}
for i = 1, #KEYS, 2 do
  local h = load(KEYS[i])
  local s, f = totals(KEYS[i], h, minute, window, false)
  local flying = redis.call('ZCOUNT', KEYS[i + 1], '(' .. int(now), '+inf')
  out[#out + 1] = { int(num(h, 'ou')), int(num(h, 'lu')), int(s), int(f), h['lat'] or '', int(flying) }
end
return out
`;

const keysOf = (routeId: string): [string, string] => [`gw:rt:${routeId}`, `gw:cc:${routeId}`];

/**
 * Route state shared by all processes through Redis. While Redis is down each process falls back
 * to its own memory: breakers and concurrency limits keep working, but per process.
 */
@Injectable()
export class RouteStateService implements RouteStateStore {
  private readonly local: MemoryRouteStateStore;
  private readonly localLeases = new WeakSet<RouteLease>();

  constructor(
    private readonly redis: GatewayRedis,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.local = new MemoryRouteStateStore(() => this.now());
  }

  async snapshot(routeIds: readonly string[]): Promise<Map<string, RouteSnapshot>> {
    if (routeIds.length === 0) return new Map();
    const now = this.now();
    let rows: string[][];
    try {
      rows = (await this.redis.run(SNAPSHOT, routeIds.flatMap(keysOf), [
        now,
        BREAKER.windowMinutes,
      ])) as string[][];
    } catch {
      return this.local.snapshot(routeIds);
    }
    return new Map(
      routeIds.map((routeId, i) => {
        const row = rows[i];
        if (!row) return [routeId, EMPTY_SNAPSHOT];
        const [openUntil = 0, limitedUntil = 0, samples = 0, failures = 0, , inFlight = 0] =
          row.map(Number);
        const pausedUntil = Math.max(openUntil, limitedUntil);
        return [
          routeId,
          {
            breaker: openUntil === 0 ? 'closed' : openUntil > now ? 'open' : 'half_open',
            pausedUntil: pausedUntil > now ? pausedUntil : null,
            samples,
            failures,
            latencyMs: row[4] === '' ? null : Number(row[4]),
            inFlight,
          },
        ];
      }),
    );
  }

  async acquire(lease: RouteLease): Promise<'admitted' | 'paused' | 'capacity'> {
    try {
      return (await this.redis.run(ACQUIRE, keysOf(lease.routeId), [
        this.now(),
        lease.leaseId,
        lease.maxConcurrency ?? -1,
        lease.ttlMs,
        BREAKER.probeLeaseMs,
        KEY_TTL_MS,
      ])) as 'admitted' | 'paused' | 'capacity';
    } catch {
      this.localLeases.add(lease);
      return this.local.acquire(lease);
    }
  }

  async release(lease: RouteLease, outcome: RouteOutcome): Promise<void> {
    if (this.localLeases.has(lease)) return this.local.release(lease, outcome);
    const value =
      outcome.kind === 'success'
        ? outcome.latencyMs
        : outcome.kind === 'rate_limited'
          ? outcome.pauseMs
          : 0;
    try {
      await this.redis.run(RELEASE, keysOf(lease.routeId), [
        this.now(),
        lease.leaseId,
        outcome.kind,
        Math.round(value),
        BREAKER.consecutiveFailures,
        BREAKER.minimumSamples,
        BREAKER.failureRatioPercent,
        BREAKER.windowMinutes,
        BREAKER.cooldownMs,
        BREAKER.maxCooldownMs,
        KEY_TTL_MS,
      ]);
    } catch {
      // The lease frees itself after its lifetime.
      await this.local.release(lease, outcome);
    }
  }

  private now(): number {
    return this.clock.now().getTime();
  }
}
