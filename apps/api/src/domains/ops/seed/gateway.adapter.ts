// Every call the seed makes into the gateway domain: real requests against the demo provider.
import type { INestApplicationContext } from '@nestjs/common';
import {
  GATEWAY_CLIENT,
  GatewayError,
  type Funding,
  type GatewayClient,
  type Principal,
} from '@muxai/contracts';
import { DEMO_MODELS } from '@muxai/gateway';
import { DemoCatalogService } from '../../gateway/demo-catalog.service.ts';

export type SeedRequestResult = 'completed' | 'refused' | 'already-used';

export function gatewayAdapter(app: INestApplicationContext) {
  const client = app.get<GatewayClient>(GATEWAY_CLIENT, { strict: false });
  const catalog = app.get(DemoCatalogService, { strict: false });

  const embeddingModelId = DEMO_MODELS.find((model) => model.kind === 'EMBEDDING')?.id ?? '';

  async function outcome(run: () => Promise<void>): Promise<SeedRequestResult> {
    try {
      await run();
      return 'completed';
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      // A request that was refused earlier leaves no usage record but its ID stays taken.
      if (error.details.reason === 'duplicate_request_id') return 'already-used';
      if (error.code === 'insufficient_credit') return 'refused';
      throw error;
    }
  }

  return {
    ensureCatalog: () => catalog.ensure(),
    models: DEMO_MODELS,
    chatModelIds: DEMO_MODELS.filter((model) => model.kind === 'CHAT').map((model) => model.id),
    chat(input: {
      principal: Principal;
      requestId: string;
      modelId: string;
      prompt: string;
      surface: 'studio_chat' | 'studio_playground';
      funding?: Funding;
    }): Promise<SeedRequestResult> {
      return outcome(async () => {
        const events = client.chat(
          {
            model: input.modelId,
            messages: [{ role: 'user', content: input.prompt }],
            maxOutputTokens: 400,
            stream: true,
          },
          input.principal,
          { funding: input.funding ?? 'wallet', requestId: input.requestId, surface: input.surface },
        );
        for await (const event of events) {
          if (event.type === 'error') throw event.error;
        }
      });
    },
    embed(input: { principal: Principal; requestId: string; text: string }): Promise<SeedRequestResult> {
      return outcome(async () => {
        await client.embed({ model: embeddingModelId, input: [input.text] }, input.principal, {
          funding: 'wallet',
          requestId: input.requestId,
        });
      });
    },
  };
}
