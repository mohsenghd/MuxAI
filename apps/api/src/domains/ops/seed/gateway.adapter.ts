// Every call the seed makes into the gateway domain: real requests against the demo provider.
import type { INestApplicationContext } from '@nestjs/common';
import { GATEWAY_CLIENT, GatewayError, type GatewayClient, type Principal } from '@muxai/contracts';
import { DEMO_MODELS } from '@muxai/gateway';
import { DemoCatalogService } from '../../gateway/demo-catalog.service.ts';

export type SeedRequestResult = 'completed' | 'refused' | 'already-used';

export function gatewayAdapter(app: INestApplicationContext) {
  const client = app.get<GatewayClient>(GATEWAY_CLIENT, { strict: false });
  const catalog = app.get(DemoCatalogService, { strict: false });

  return {
    ensureCatalog: () => catalog.ensure(),
    models: DEMO_MODELS,
    chatModelIds: DEMO_MODELS.filter((model) => model.kind === 'CHAT').map((model) => model.id),
    async chat(input: {
      principal: Principal;
      requestId: string;
      modelId: string;
      prompt: string;
      surface: 'studio_chat' | 'studio_playground';
    }): Promise<SeedRequestResult> {
      try {
        const events = client.chat(
          {
            model: input.modelId,
            messages: [{ role: 'user', content: input.prompt }],
            maxOutputTokens: 400,
            stream: true,
          },
          input.principal,
          { funding: 'wallet', requestId: input.requestId, surface: input.surface },
        );
        for await (const event of events) {
          if (event.type === 'error') throw event.error;
        }
        return 'completed';
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        // A request that was refused earlier leaves no usage record but its ID stays taken.
        if (error.message.includes('already been used')) return 'already-used';
        if (error.code === 'insufficient_credit') return 'refused';
        throw error;
      }
    },
  };
}
