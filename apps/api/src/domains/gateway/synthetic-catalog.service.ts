import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { AppError } from '@muxai/contracts';
import { SYNTHETIC_MODELS, SYNTHETIC_PROVIDER } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { ENV } from '../../common/tokens.ts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Provider, models and routes of the local synthetic subscription supplier. Unlike the demo catalog
 * nothing creates them on its own: without supply accounts the models could not answer. The seed
 * and the tests ask for them. DEMO mode only; the models carry the demo flag, so every screen and
 * response that labels demo models labels these too, and LIVE mode never lists them.
 */
@Injectable()
export class SyntheticCatalogService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
  ) {}

  /** Repeatable. Operator changes survive, except for the address, which follows the environment. */
  async ensure(options: { supplierId?: string } = {}): Promise<{ providerId: string }> {
    if (this.env.MUXAI_MODE !== 'demo') {
      throw AppError.conflict(
        'DEMO_FIXTURE',
        'The synthetic supplier is not available in live mode.',
      );
    }
    const { client } = this.prisma;
    const baseUrl = this.env.SYNTHETIC_SUPPLIER_URL;
    // The accounts' keys follow this address, so it must not leave the machine.
    if (!LOOPBACK.has(new URL(baseUrl).hostname)) {
      throw AppError.conflict('DEMO_FIXTURE', 'The synthetic supplier must be on this machine.');
    }
    await client.$transaction([
      client.gatewayProvider.upsert({
        where: { id: SYNTHETIC_PROVIDER.id },
        create: {
          ...SYNTHETIC_PROVIDER,
          kind: 'synthetic_subscription',
          baseUrl,
          enabled: true,
          supplyType: 'SUBSCRIPTION_CAPACITY',
          supplierId: options.supplierId ?? null,
        },
        update: { baseUrl, ...(options.supplierId ? { supplierId: options.supplierId } : {}) },
      }),
      client.aiModel.createMany({
        data: SYNTHETIC_MODELS.map((model) => ({
          id: model.id,
          displayName: model.displayName,
          kind: 'CHAT' as const,
          capabilities: { ...model.capabilities },
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          enabled: true,
          demo: true,
        })),
        skipDuplicates: true,
      }),
      client.providerRoute.createMany({
        data: SYNTHETIC_MODELS.map((model) => ({
          id: model.routeId,
          modelId: model.id,
          providerId: SYNTHETIC_PROVIDER.id,
          upstreamModel: model.id,
        })),
        skipDuplicates: true,
      }),
    ]);
    return { providerId: SYNTHETIC_PROVIDER.id };
  }
}
