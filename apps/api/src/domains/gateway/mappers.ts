import { formatNanoUsd } from '@muxai/contracts';
import type { UnitPrices, UnitPricesDto } from '@muxai/contracts';

export function toPricesDto(prices: UnitPrices): UnitPricesDto {
  return {
    input: formatNanoUsd(prices.input),
    cachedInput: formatNanoUsd(prices.cachedInput),
    cacheWrite: formatNanoUsd(prices.cacheWrite),
    output: formatNanoUsd(prices.output),
    ...(prices.perImage === undefined ? {} : { perImage: formatNanoUsd(prices.perImage) }),
    ...(prices.perAudioSecond === undefined
      ? {}
      : { perAudioSecond: formatNanoUsd(prices.perAudioSecond) }),
    ...(prices.perVideoSecond === undefined
      ? {}
      : { perVideoSecond: formatNanoUsd(prices.perVideoSecond) }),
    ...(prices.perRequest === undefined ? {} : { perRequest: formatNanoUsd(prices.perRequest) }),
  };
}
