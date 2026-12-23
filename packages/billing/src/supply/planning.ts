// Planning rate: what a unit of fixed-price capacity is worth if it is used as planned. It feeds
// the margin guard, ranking and allocation. It is never an expense.
import { BPS_DENOMINATOR, TOKENS_PER_PRICE_UNIT } from '@muxai/contracts';
import type { NanoUsd, QuotaUnit, UnitPrices } from '@muxai/contracts';
import { assertBps, divCeil } from '../integer.ts';

export interface PlanningInputs {
  /** Landed cost of the term. */
  landedCost: NanoUsd;
  /** Units the supplier allows over the whole term. */
  allowance: bigint;
  /** Share of the allowance expected to be used. */
  targetUtilizationBps: number;
}

/**
 * ceil(landed / (allowance x target) x `perUnits`). Divided once, so the expected usable units are
 * not rounded on the way.
 */
export function planningRate(inputs: PlanningInputs, perUnits = TOKENS_PER_PRICE_UNIT): NanoUsd {
  const { landedCost, allowance, targetUtilizationBps } = inputs;
  if (landedCost < 0n) throw new RangeError('landed cost must not be negative');
  if (allowance <= 0n) throw new RangeError('allowance must be positive');
  const target = assertBps(targetUtilizationBps, 10_000, 'target utilization');
  if (target === 0n) throw new RangeError('target utilization must be positive');
  return divCeil(landedCost * perUnits * BPS_DENOMINATOR, allowance * target);
}

const FREE: UnitPrices = { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };

/**
 * The planning rate in the billing dimension the quota is counted in. `null` for units that say
 * nothing about usage (credits, inference units, custom): then the operator must state the rate.
 */
export function planningUnitCosts(inputs: PlanningInputs, unit: QuotaUnit): UnitPrices | null {
  switch (unit) {
    case 'TOKENS_TOTAL': {
      const rate = planningRate(inputs);
      return { input: rate, cachedInput: rate, cacheWrite: rate, output: rate };
    }
    case 'TOKENS_INPUT': {
      const rate = planningRate(inputs);
      return { input: rate, cachedInput: rate, cacheWrite: rate, output: 0n };
    }
    case 'TOKENS_OUTPUT':
      return { ...FREE, output: planningRate(inputs) };
    case 'REQUESTS':
      return { ...FREE, perRequest: planningRate(inputs, 1n) };
    case 'IMAGES':
      return { ...FREE, perImage: planningRate(inputs, 1n) };
    case 'AUDIO_MS':
      return { ...FREE, perAudioSecond: planningRate(inputs, 1000n) };
    case 'VIDEO_MS':
      return { ...FREE, perVideoSecond: planningRate(inputs, 1000n) };
    case 'INFERENCE_UNITS':
    case 'CREDITS':
    case 'CUSTOM':
      return null;
  }
}
