import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { DEMO_MODELS, DEMO_PROVIDER } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import { ENV } from '../../common/tokens.ts';

/**
 * DEMO mode only: makes sure the labelled demo provider, models, routes and cost versions exist.
 * Operator edits survive a restart. Only the capabilities of the demo models follow this build: they
 * describe what the demo provider can do, and operators cannot edit them.
 */
@Injectable()
export class DemoCatalogService implements OnApplicationBootstrap {
  private readonly logger = new Logger('DemoCatalog');
  private ready: Promise<void> | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.ensure();
    } catch (error) {
      // An unmigrated or unreachable database must not stop the process: readiness reports it,
      // and the next catalog read tries again.
      this.logger.error(
        `demo catalog not ready: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }

  /** Runs once per process after the first success. */
  ensure(): Promise<void> {
    if (this.env.MUXAI_MODE !== 'demo') return Promise.resolve();
    this.ready ??= this.insertMissing().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private async insertMissing(): Promise<void> {
    const { client } = this.prisma;
    const existing = await client.aiModel.findMany({
      where: { demo: true },
      select: { id: true, capabilities: true },
    });
    const outdated = DEMO_MODELS.filter((model) => {
      const row = existing.find(({ id }) => id === model.id);
      return row && !isDeepStrictEqual(row.capabilities, { ...model.capabilities });
    });
    // ON CONFLICT DO NOTHING keeps this safe when api and worker start together.
    await client.$transaction([
      ...outdated.map((model) =>
        client.aiModel.updateMany({
          where: { id: model.id, demo: true },
          data: { capabilities: { ...model.capabilities } },
        }),
      ),
      client.gatewayProvider.createMany({
        data: [{ ...DEMO_PROVIDER, kind: 'demo', enabled: true, healthStatus: 'HEALTHY' }],
        skipDuplicates: true,
      }),
      client.aiModel.createMany({
        data: DEMO_MODELS.map((model) => ({
          id: model.id,
          displayName: model.displayName,
          kind: model.kind,
          capabilities: { ...model.capabilities },
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          ...(model.media ? { media: { ...model.media } } : {}),
          enabled: true,
          demo: true,
        })),
        skipDuplicates: true,
      }),
      client.providerRoute.createMany({
        data: DEMO_MODELS.map((model) => ({
          id: model.routeId,
          modelId: model.id,
          providerId: DEMO_PROVIDER.id,
          upstreamModel: model.upstreamModel,
        })),
        skipDuplicates: true,
      }),
      client.routeCostVersion.createMany({
        data: DEMO_MODELS.map((model) => ({
          id: model.costVersionId,
          routeId: model.routeId,
          ...model.landedUnitCosts,
          effectiveFrom: new Date('2026-01-01T00:00:00Z'),
          source: 'demo fixture',
        })),
        skipDuplicates: true,
      }),
    ]);
  }
}
