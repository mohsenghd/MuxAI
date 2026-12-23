// HTTP DTOs of the gateway domain's session-authenticated surface. File owner: NOVA.
// The customer `/v1` dialects are defined by the upstream vendors' documentation, not here.
// Wave 1 surface:
//   GET /api/models -> { data: ModelDto[] }   (models the current workspace may use, with its prices)
import { z } from 'zod';
import { nonNegativeMoneyStringSchema } from '../money.ts';

export const unitPricesDtoSchema = z.object({
  /** USD per 1,000,000 tokens. */
  input: nonNegativeMoneyStringSchema,
  cachedInput: nonNegativeMoneyStringSchema,
  cacheWrite: nonNegativeMoneyStringSchema,
  output: nonNegativeMoneyStringSchema,
  perImage: nonNegativeMoneyStringSchema.optional(),
  perAudioSecond: nonNegativeMoneyStringSchema.optional(),
  perVideoSecond: nonNegativeMoneyStringSchema.optional(),
  perRequest: nonNegativeMoneyStringSchema.optional(),
});
export type UnitPricesDto = z.infer<typeof unitPricesDtoSchema>;

export const modelDtoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  capabilities: z.object({
    streaming: z.boolean(),
    tools: z.boolean(),
    structuredOutput: z.boolean(),
    vision: z.boolean(),
    embeddings: z.boolean(),
    image: z.boolean(),
    audio: z.boolean(),
    video: z.boolean(),
  }),
  contextWindow: z.number().int().nullable(),
  maxOutputTokens: z.number().int().nullable(),
  prices: unitPricesDtoSchema.nullable(),
  demo: z.boolean(),
});
export type ModelDto = z.infer<typeof modelDtoSchema>;
