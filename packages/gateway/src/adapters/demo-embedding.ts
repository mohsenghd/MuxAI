// Deterministic local vectors: signed feature hashing of words and character trigrams, L2
// normalized. Texts that share words score higher, so retrieval can be demonstrated offline. This
// is not a trained embedding model and has no notion of meaning.
import type { CanonicalEmbeddingRequest, CanonicalEmbeddingResult } from '@muxai/contracts';
import { emptyUsage } from '@muxai/contracts';
import { embeddingInputTokens } from '../tokens.ts';

export const DEMO_EMBEDDING_DIMENSIONS = 256;

export function demoEmbedding(req: CanonicalEmbeddingRequest): CanonicalEmbeddingResult {
  const dimensions = req.dimensions ?? DEMO_EMBEDDING_DIMENSIONS;
  return {
    embeddings: req.input.map((text) => embed(text, dimensions)),
    usage: {
      ...emptyUsage('provider'),
      inputTokens: embeddingInputTokens(req.input, false),
      requests: 1,
    },
  };
}

function embed(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const add = (feature: string, weight: number): void => {
    const hash = fnv1a(feature);
    const index = hash % dimensions;
    vector[index] = (vector[index] ?? 0) + ((hash & 0x80000000) === 0 ? weight : -weight);
  };
  // NFKC joins presentation forms; Arabic yeh and kaf are unified with their Persian letters.
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('\u064A', '\u06CC')
    .replaceAll('\u0643', '\u06A9');
  for (const word of normalized.match(/[\p{L}\p{N}]+/gu) ?? []) {
    add(`w:${word}`, 1);
    const padded = `_${word}_`;
    for (let i = 0; i + 3 <= padded.length; i += 1) add(`t:${padded.slice(i, i + 3)}`, 0.3);
  }
  const norm = Math.hypot(...vector);
  // Text without letters or digits still needs a valid unit vector.
  if (norm === 0) return vector.map((_, i) => (i === 0 ? 1 : 0));
  return vector.map((value) => value / norm);
}

/** Unsigned 32-bit FNV-1a over UTF-16 code units, with a final mix for the low bits. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 15;
  return Math.imul(hash, 0x85ebca6b) >>> 0;
}
