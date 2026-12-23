// From a request or its usage to amounts in the unit of a quota. Integers only, rounded up.
import { AppError } from '@muxai/contracts';
import type { CapacityEstimate, NormalizedUsage } from '@muxai/contracts';
import type { SupplyQuotaDefinition } from '@muxai/database';

const MILLION = 1_000_000n;

/** Quantities of one attempt. Token categories do not overlap. */
export interface Quantities {
  requests: bigint;
  inputTokens: bigint;
  cachedInputTokens: bigint;
  cacheWriteTokens: bigint;
  outputTokens: bigint;
  images: bigint;
  audioMs: bigint;
  videoMs: bigint;
}

export const QUOTA_DIMENSIONS = [
  'requests',
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteTokens',
  'outputTokens',
  'images',
  'audioMs',
  'videoMs',
] as const satisfies readonly (keyof Quantities)[];

export type Coefficients = Partial<Record<keyof Quantities, string>>;

function whole(value: number | undefined, name: string): bigint {
  const n = value ?? 0;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw AppError.badRequest('INVALID_ESTIMATE', `${name} must be a non-negative whole number`);
  }
  return BigInt(n);
}

const milliseconds = (seconds: number): bigint => BigInt(Math.ceil(seconds * 1_000)); // not money

/** The most the attempt may use. */
export function maximumOf(estimate: CapacityEstimate): Quantities {
  return {
    requests: whole(estimate.requests, 'requests'),
    inputTokens: whole(estimate.inputTokens, 'inputTokens'),
    cachedInputTokens: 0n,
    cacheWriteTokens: 0n,
    outputTokens: whole(estimate.maxOutputTokens, 'maxOutputTokens'),
    images: whole(estimate.images, 'images'),
    audioMs: whole(estimate.audioMs, 'audioMs'),
    videoMs: whole(estimate.videoMs, 'videoMs'),
  };
}

/** The supplier refused before producing anything: one request and the input. */
export function refusedOf(estimate: CapacityEstimate): Quantities {
  return {
    ...maximumOf(estimate),
    requests: 1n,
    outputTokens: 0n,
    images: 0n,
    audioMs: 0n,
    videoMs: 0n,
  };
}

/** An attempt that reached the supplier is at least one request, whatever the usage says. */
export function quantitiesOf(usage: NormalizedUsage): Quantities {
  return {
    requests: BigInt(Math.max(1, usage.requests)),
    inputTokens: BigInt(usage.inputTokens),
    cachedInputTokens: BigInt(usage.cachedInputTokens),
    cacheWriteTokens: BigInt(usage.cacheWriteTokens),
    outputTokens: BigInt(usage.outputTokens),
    images: BigInt(usage.images),
    audioMs: milliseconds(usage.audioSeconds),
    videoMs: milliseconds(usage.videoSeconds),
  };
}

export function mapQuantities(q: Quantities, change: (n: bigint) => bigint): Quantities {
  return Object.fromEntries(
    QUOTA_DIMENSIONS.map((dimension) => [dimension, change(q[dimension])]),
  ) as unknown as Quantities;
}

export type UnitRule = Pick<SupplyQuotaDefinition, 'unit' | 'coefficients' | 'modelMultipliers'>;

/** `estimated`: which part of the input is cached is unknown, so the dearest category counts. */
export function amountIn(
  rule: UnitRule,
  q: Quantities,
  modelId: string,
  estimated: boolean,
): bigint {
  const base = baseAmount(rule, q, estimated);
  const multiplier = (rule.modelMultipliers as Record<string, string>)[modelId];
  return divideUp(
    base * (multiplier === undefined ? MILLION : BigInt(multiplier)),
    MILLION * MILLION,
  );
}

/** In millionths of the unit. */
function baseAmount({ unit, coefficients }: UnitRule, q: Quantities, estimated: boolean): bigint {
  const input = q.inputTokens + q.cachedInputTokens + q.cacheWriteTokens;
  switch (unit) {
    case 'REQUESTS':
      return q.requests * MILLION;
    case 'TOKENS_INPUT':
      return input * MILLION;
    case 'TOKENS_OUTPUT':
      return q.outputTokens * MILLION;
    case 'TOKENS_TOTAL':
      return (input + q.outputTokens) * MILLION;
    case 'IMAGES':
      return q.images * MILLION;
    case 'AUDIO_MS':
      return q.audioMs * MILLION;
    case 'VIDEO_MS':
      return q.videoMs * MILLION;
    case 'INFERENCE_UNITS':
    case 'CREDITS':
    case 'CUSTOM': {
      const rates = coefficients as Coefficients;
      const rate = (dimension: keyof Quantities): bigint => BigInt(rates[dimension] ?? '0');
      if (!estimated) {
        return QUOTA_DIMENSIONS.reduce((sum, d) => sum + rate(d) * q[d], 0n);
      }
      const dearest = [rate('cachedInputTokens'), rate('cacheWriteTokens')].reduce(
        (max, r) => (r > max ? r : max),
        rate('inputTokens'),
      );
      return (
        dearest * input +
        (['requests', 'outputTokens', 'images', 'audioMs', 'videoMs'] as const).reduce(
          (sum, d) => sum + rate(d) * q[d],
          0n,
        )
      );
    }
  }
}

function divideUp(n: bigint, by: bigint): bigint {
  return (n + by - 1n) / by;
}
