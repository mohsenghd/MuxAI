import { Controller, Get } from '@nestjs/common';
import { formatNanoUsd } from '@muxai/contracts';
import type { ModelDto, Principal, UnitPrices, UnitPricesDto } from '@muxai/contracts';
import { CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';

@Controller('api/models')
export class ModelsController {
  constructor(private readonly catalog: CatalogService) {}

  /** Models the workspace may use, with its own prices (`null` = not priced, cannot be used). */
  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<{ data: ModelDto[] }> {
    const models = await this.catalog.listModels(principal);
    return {
      data: models.map(({ createdAt: _createdAt, prices, ...model }) => ({
        ...model,
        prices: prices ? toPricesDto(prices) : null,
      })),
    };
  }
}

function toPricesDto(prices: UnitPrices): UnitPricesDto {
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
