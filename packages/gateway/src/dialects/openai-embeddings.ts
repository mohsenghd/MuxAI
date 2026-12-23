// Inbound OpenAI embeddings dialect. Shapes checked 2026-12-23 against
// https://developers.openai.com/api/reference/resources/embeddings/methods/create/
import { z } from 'zod';
import type { CanonicalEmbeddingRequest, NormalizedUsage } from '@muxai/contracts';
import { invalid, parseBody, unknownParameters } from './common.ts';

const schema = z.looseObject({
  model: z.string().min(1).max(256),
  input: z.union([
    z.string().min(1),
    z
      .array(z.union([z.string().min(1), z.number(), z.array(z.number())]))
      .min(1)
      .max(2_048),
  ]),
  encoding_format: z.enum(['float', 'base64']).nullish(),
  dimensions: z.number().int().min(1).max(4_096).nullish(),
});
const UNDERSTOOD = new Set(Object.keys(schema.shape));

export interface ParsedOpenAiEmbedding {
  request: CanonicalEmbeddingRequest;
  encoding: 'float' | 'base64';
  ignoredParameters: string[];
}

export function parseOpenAiEmbeddingRequest(body: unknown): ParsedOpenAiEmbedding {
  const input = parseBody(schema, body);
  const texts = typeof input.input === 'string' ? [input.input] : input.input;
  if (!texts.every((text) => typeof text === 'string')) {
    // Token IDs belong to one vendor's tokenizer and mean nothing to another supplier.
    throw invalid("Token arrays are not supported; send strings in 'input'.", 'input');
  }
  return {
    request: {
      model: input.model,
      input: texts,
      ...(input.dimensions ? { dimensions: input.dimensions } : {}),
    },
    encoding: input.encoding_format ?? 'float',
    ignoredParameters: unknownParameters(input, UNDERSTOOD),
  };
}

export function toOpenAiEmbeddingResponse(
  model: string,
  embeddings: number[][],
  usage: NormalizedUsage,
  encoding: 'float' | 'base64',
): Record<string, unknown> {
  const tokens = usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens;
  return {
    object: 'list',
    data: embeddings.map((embedding, index) => ({
      object: 'embedding',
      index,
      embedding: encoding === 'base64' ? toBase64(embedding) : embedding,
    })),
    model,
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  };
}

/**
 * Little-endian float32, which is what the official SDKs decode (they request base64 by default).
 * The reference page does not describe the byte layout.
 */
function toBase64(vector: number[]): string {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
  return bytes.toString('base64');
}
