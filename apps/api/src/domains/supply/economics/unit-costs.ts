import {
  formatNanoUsd,
  parseNanoUsd,
  type NanoUsd,
  type PriceListDto,
  type UnitPrices,
} from '@muxai/contracts';
import type { SupplyCostRate } from '@muxai/database';

const OPTIONAL = ['perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const;

function unitCosts(
  required: Pick<UnitPrices, 'input' | 'cachedInput' | 'cacheWrite' | 'output'>,
  optional: Record<(typeof OPTIONAL)[number], NanoUsd | null>,
): UnitPrices {
  const result: UnitPrices = { ...required };
  for (const key of OPTIONAL) {
    const value = optional[key];
    if (value !== null) result[key] = value;
  }
  return result;
}

export const planningCostsOf = (row: SupplyCostRate): UnitPrices =>
  unitCosts(
    {
      input: row.input,
      cachedInput: row.cachedInput,
      cacheWrite: row.cacheWrite,
      output: row.output,
    },
    row,
  );

export const feesOf = (row: SupplyCostRate): UnitPrices =>
  unitCosts(
    {
      input: row.feeInput,
      cachedInput: row.feeCachedInput,
      cacheWrite: row.feeCacheWrite,
      output: row.feeOutput,
    },
    {
      perImage: row.feePerImage,
      perAudioSecond: row.feePerAudioSecond,
      perVideoSecond: row.feePerVideoSecond,
      perRequest: row.feePerRequest,
    },
  );

export const feeColumns = (fees: UnitPrices) => ({
  feeInput: fees.input,
  feeCachedInput: fees.cachedInput,
  feeCacheWrite: fees.cacheWrite,
  feeOutput: fees.output,
  feePerImage: fees.perImage ?? null,
  feePerAudioSecond: fees.perAudioSecond ?? null,
  feePerVideoSecond: fees.perVideoSecond ?? null,
  feePerRequest: fees.perRequest ?? null,
});

export const parseUnitCosts = (dto: {
  [K in keyof PriceListDto]: PriceListDto[K] | undefined;
}): UnitPrices =>
  Object.fromEntries(
    Object.entries(dto).flatMap(([key, value]) => (value ? [[key, parseNanoUsd(value)]] : [])),
  ) as unknown as UnitPrices;

export const formatUnitCosts = (costs: UnitPrices): PriceListDto =>
  Object.fromEntries(
    Object.entries(costs).map(([key, value]) => [key, formatNanoUsd(value as NanoUsd)]),
  ) as PriceListDto;

/** What the margin guard compares with a price: planning rate plus fee, per dimension. */
export function effectiveCostsOf(row: SupplyCostRate): UnitPrices {
  const planning = planningCostsOf(row);
  const fees = feesOf(row);
  const dimensions = [...Object.keys(planning), ...Object.keys(fees)] as (keyof UnitPrices)[];
  return Object.fromEntries(
    dimensions.map((key) => [key, (planning[key] ?? 0n) + (fees[key] ?? 0n)]),
  ) as unknown as UnitPrices;
}
