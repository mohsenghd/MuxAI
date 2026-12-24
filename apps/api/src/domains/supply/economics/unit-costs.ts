import {
  formatNanoUsd,
  parseNanoUsd,
  type NanoUsd,
  type PriceListDto,
  type UnitPrices,
} from '@muxai/contracts';
import type { SupplyCostRate } from '@muxai/database';

/** Largest BIGINT. */
export const MAX_UNIT_COST = 9_223_372_036_854_775_807n;

type Dimension = 'input' | 'cachedInput' | 'cacheWrite' | 'output';
type OptionalDimension = 'perImage' | 'perAudioSecond' | 'perVideoSecond' | 'perRequest';
/** The money columns of a cost-rate row. */
export type RateColumns = Pick<
  SupplyCostRate,
  | Dimension
  | OptionalDimension
  | `fee${Capitalize<Dimension>}`
  | `fee${Capitalize<OptionalDimension>}`
  | `overflow${Capitalize<Dimension>}`
  | `overflow${Capitalize<OptionalDimension>}`
>;

const OPTIONAL = ['perImage', 'perAudioSecond', 'perVideoSecond', 'perRequest'] as const;

function unitCosts(
  required: Pick<UnitPrices, Dimension>,
  optional: Record<(typeof OPTIONAL)[number], NanoUsd | null>,
): UnitPrices {
  const result: UnitPrices = { ...required };
  for (const key of OPTIONAL) {
    const value = optional[key];
    if (value !== null) result[key] = value;
  }
  return result;
}

export const planningCostsOf = (row: RateColumns): UnitPrices =>
  unitCosts(
    {
      input: row.input,
      cachedInput: row.cachedInput,
      cacheWrite: row.cacheWrite,
      output: row.output,
    },
    row,
  );

export const feesOf = (row: RateColumns): UnitPrices =>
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

/** The metered rate beyond the prepaid amount; `null` = none is on file, so nothing may overflow. */
export function overflowCostsOf(row: RateColumns): UnitPrices | null {
  const { overflowInput: input, overflowCachedInput: cachedInput } = row;
  const { overflowCacheWrite: cacheWrite, overflowOutput: output } = row;
  if (input === null || cachedInput === null || cacheWrite === null || output === null) return null;
  return unitCosts(
    { input, cachedInput, cacheWrite, output },
    {
      perImage: row.overflowPerImage,
      perAudioSecond: row.overflowPerAudioSecond,
      perVideoSecond: row.overflowPerVideoSecond,
      perRequest: row.overflowPerRequest,
    },
  );
}

export const overflowColumns = (costs: UnitPrices | null) => ({
  overflowInput: costs?.input ?? null,
  overflowCachedInput: costs?.cachedInput ?? null,
  overflowCacheWrite: costs?.cacheWrite ?? null,
  overflowOutput: costs?.output ?? null,
  overflowPerImage: costs?.perImage ?? null,
  overflowPerAudioSecond: costs?.perAudioSecond ?? null,
  overflowPerVideoSecond: costs?.perVideoSecond ?? null,
  overflowPerRequest: costs?.perRequest ?? null,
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

/**
 * What the margin guard compares with a price: planning rate plus fee, per dimension. With
 * `beyond` the dearer of that and the metered rate, as `marginUnitCosts` of the router: any unit of
 * a request may land beyond the bundle.
 */
export function effectiveCostsOf(row: RateColumns, beyond: UnitPrices | null = null): UnitPrices {
  const planning = planningCostsOf(row);
  const fees = feesOf(row);
  const dimensions = Object.keys({ ...planning, ...fees, ...beyond }) as (keyof UnitPrices)[];
  return Object.fromEntries(
    dimensions.map((key) => {
      const [inside, outside] = [(planning[key] ?? 0n) + (fees[key] ?? 0n), beyond?.[key] ?? 0n];
      return [key, inside > outside ? inside : outside];
    }),
  ) as unknown as UnitPrices;
}
