import { Controller, Get } from '@nestjs/common';
import type { ModelDto, Principal } from '@muxai/contracts';
import { CurrentPrincipal } from '../../common/auth/decorators.ts';
import { CatalogService } from './catalog.service.ts';
import { toPricesDto } from './mappers.ts';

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
