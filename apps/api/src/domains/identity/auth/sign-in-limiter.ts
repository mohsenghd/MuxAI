// Sign-in throttling. A password is guessed from somewhere, so what gets slower is that somewhere:
//   network             the first 50 attempts in 15 minutes are free, then each needs a longer wait
//   network + account   the first 5 failures are free, then each needs a longer wait
//   account             attempts from more than 10 networks at once: networks the user has not
//                       signed in from have to wait until the window ends (credential stuffing)
// No single third party can lock an account: one network is one entry in the last list, and a network
// the user has a recent session from is exempt from it. Redis failures fail closed.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { CLOCK, type Clock } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { REDIS } from '../../../common/tokens.ts';
import { ATTEMPT_POLICIES, clientNetwork, tooManyAttempts, unavailable } from './attempt-limiter.ts';

const { windowMs: WINDOW_MS, perIp: NETWORK_FREE, perSubject: MAX_NETWORKS } = ATTEMPT_POLICIES.login;
export const SIGN_IN_PAIR_FREE = 5;
const PAIR_FIRST_DELAY_MS = 5_000;
const NETWORK_FIRST_DELAY_MS = 60_000;
const MAX_DELAY_MS = WINDOW_MS;
/** Failures of one network on one account are remembered this long after the last of them. */
const PAIR_MEMORY_MS = 60 * 60_000;
const KNOWN_NETWORK_MS = 30 * 86_400_000;

// KEYS: network, pair, networks of the account.
// ARGV: now, window, max delay, network free, network first delay, pair free, pair first delay,
//       pair memory, network name, max networks, 1 when the network is exempt from the last limit.
// Counters are "count:blocked until". All limits are checked before any is counted, atomically.
// Returns {0, 0} when allowed, else {1 = network or pair, 2 = account; milliseconds to wait}.
const ATTEMPT = `
local now = tonumber(ARGV[1])
local function read(key)
  local value = redis.call('GET', key)
  if not value then return 0, 0 end
  local count, blocked = string.match(value, '^(%d+):(%d+)$')
  return tonumber(count or string.match(value, '^%d+') or '0'), tonumber(blocked or '0')
end
local function blocked_until(count, free, first)
  if count < free then return 0 end
  local delay = first * 2 ^ math.min(count - free, 20)
  if delay > tonumber(ARGV[3]) then delay = tonumber(ARGV[3]) end
  return now + delay
end
local net_count, net_until = read(KEYS[1])
local pair_count, pair_until = read(KEYS[2])
local wait = math.max(net_until, pair_until) - now
if wait > 0 then return {1, wait} end
local exempt = ARGV[11] == '1' or redis.call('HEXISTS', KEYS[3], ARGV[9]) == 1
if not exempt and redis.call('HLEN', KEYS[3]) >= tonumber(ARGV[10]) then
  return {2, math.max(redis.call('PTTL', KEYS[3]), 1)}
end
net_count = net_count + 1
net_until = blocked_until(net_count, tonumber(ARGV[4]), tonumber(ARGV[5]))
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 1 then ttl = tonumber(ARGV[2]) end
ttl = math.max(ttl, net_until - now)
redis.call('SET', KEYS[1], string.format('%d:%d', net_count, net_until), 'PX', string.format('%d', ttl))
pair_count = pair_count + 1
pair_until = blocked_until(pair_count, tonumber(ARGV[6]), tonumber(ARGV[7]))
redis.call('SET', KEYS[2], string.format('%d:%d', pair_count, pair_until), 'PX', ARGV[8])
if ARGV[11] ~= '1' then
  redis.call('HSET', KEYS[3], ARGV[9], '1')
  if redis.call('PTTL', KEYS[3]) < 1 then redis.call('PEXPIRE', KEYS[3], ARGV[2]) end
end
return {0, 0}
`;

// The password was right. The pair starts over; the network gets back only this attempt, so an
// attacker with one valid account cannot clear the failures on others, nor the wait they earned.
// KEYS as above. ARGV: network free, network name.
const SUCCEED = `
redis.call('DEL', KEYS[2])
redis.call('HDEL', KEYS[3], ARGV[2])
local value = redis.call('GET', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if not value or ttl < 1 then return 0 end
local count, blocked = string.match(value, '^(%d+):(%d+)$')
count = tonumber(count or '1') - 1
if count < tonumber(ARGV[1]) then blocked = '0' end
if count < 1 then redis.call('DEL', KEYS[1])
else redis.call('SET', KEYS[1], string.format('%d:', count) .. (blocked or '0'), 'PX', string.format('%d', ttl)) end
return 1
`;

@Injectable()
export class SignInLimiter {
  private readonly logger = new Logger('SignInLimiter');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Counts one attempt before the password is checked. Throws TOO_MANY_ATTEMPTS. */
  async attempt(ip: string, email: string): Promise<void> {
    let [limit, wait] = await this.count(ip, email, false);
    // Looked up for unknown addresses too: the answer does not tell which accounts exist.
    if (limit === 2 && (await this.isKnownNetwork(ip, email)))
      [limit, wait] = await this.count(ip, email, true);
    if (limit !== 0) throw tooManyAttempts(wait);
  }

  async succeed(ip: string, email: string): Promise<void> {
    try {
      await this.redis.eval(SUCCEED, 3, ...keys(ip, email), NETWORK_FREE, networkName(ip));
    } catch {
      // The counters expire on their own; a correct password must not fail here.
      this.logger.warn('sign-in limiter could not be reset');
    }
  }

  private async count(ip: string, email: string, known: boolean): Promise<[number, number]> {
    try {
      const result = await this.redis.eval(
        ATTEMPT,
        3,
        ...keys(ip, email),
        // Redis keeps real time, so do the delays.
        Date.now(),
        WINDOW_MS,
        MAX_DELAY_MS,
        NETWORK_FREE,
        NETWORK_FIRST_DELAY_MS,
        SIGN_IN_PAIR_FREE,
        PAIR_FIRST_DELAY_MS,
        PAIR_MEMORY_MS,
        networkName(ip),
        MAX_NETWORKS,
        known ? 1 : 0,
      );
      const [limit, wait] = result as [number, number];
      return [Number(limit), Number(wait)];
    } catch (error) {
      throw unavailable(this.logger, error);
    }
  }

  private async isKnownNetwork(ip: string, email: string): Promise<boolean> {
    const sessions = await this.prisma.client.session.findMany({
      where: {
        user: { email },
        createdAt: { gt: new Date(this.clock.now().getTime() - KNOWN_NETWORK_MS) },
        ip: { not: null },
      },
      select: { ip: true },
      distinct: ['ip'],
    });
    const network = clientNetwork(ip);
    return sessions.some((session) => session.ip !== null && clientNetwork(session.ip) === network);
  }
}

function keys(ip: string, email: string): [string, string, string] {
  const network = clientNetwork(ip);
  const account = sha256Hex(email);
  return [
    `auth:login:ip:${network}`,
    `auth:login:pair:${network}:${account}`,
    `auth:login:networks:${account}`,
  ];
}

/** For the per-account list one IPv6 customer (a /48 holds 65536 networks) counts once. */
function networkName(ip: string): string {
  const network = clientNetwork(ip);
  return network.endsWith('::/64') ? `${network.split(':').slice(0, 3).join(':')}::/48` : network;
}
