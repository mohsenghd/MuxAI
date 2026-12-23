// Embeddings and retrieval. Vectors are plain arrays scored in process (no pgvector). Every
// query filters by workspace and by what the member may read; embeddings are billed like any call.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, GATEWAY_CLIENT } from '@muxai/contracts';
import type { CitationDto, GatewayClient, ModelDescriptor, SessionPrincipal } from '@muxai/contracts';
import { PrismaService } from '../../common/prisma.service.ts';
import { readableBy } from './access.ts';
import { newRequestId } from './stream-run.ts';
import { searchText, searchWords, wordCoverage } from './search-text.ts';

const TOP_PASSAGES = 5;
/** Below this similarity a passage is noise, not an answer. */
const MIN_SCORE = 0.08;
/** A passage with this share of the question's words is kept whatever its vector says. */
const MIN_WORD_COVERAGE = 0.6;
const MAX_SCANNED_PASSAGES = 20_000;
const EXCERPT_CHARS = 600;

export interface Retrieved {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  text: string;
  score: number;
}

export interface CitationRef {
  documentId: string;
  chunkId: string;
}

@Injectable()
export class KnowledgeService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(GATEWAY_CLIENT) private readonly gateway: GatewayClient,
  ) {}

  async embeddingModel(principal: SessionPrincipal): Promise<ModelDescriptor> {
    const model = (await this.gateway.listModels(principal)).find((m) => m.capabilities.embeddings);
    if (!model) throw new AppError(409, 'NO_EMBEDDING_MODEL', 'No embedding model is available to you');
    return model;
  }

  async embed(
    principal: SessionPrincipal,
    model: string,
    input: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const result = await this.gateway.embed({ model, input: input.map(searchText) }, principal, {
      funding: 'subscription',
      requestId: newRequestId(),
      surface: 'studio_assistant',
      ...(signal ? { signal } : {}),
    });
    return result.embeddings;
  }

  /** `documentIds` narrows the search; null searches everything the member may read. */
  async search(
    principal: SessionPrincipal,
    query: string,
    documentIds: string[] | null,
    signal?: AbortSignal,
  ): Promise<Retrieved[]> {
    const model = await this.embeddingModel(principal);
    const where = {
      workspaceId: principal.workspaceId,
      document: {
        ...readableBy(principal),
        status: 'READY' as const,
        embeddingModel: model.id,
        ...(documentIds ? { id: { in: documentIds } } : {}),
      },
    };
    // Nothing to search: no embedding is made and nothing is billed.
    if ((await this.prisma.client.studioChunk.count({ where })) === 0) return [];
    const [vector] = await this.embed(principal, model.id, [query.slice(0, 4_000)], signal);
    if (!vector) return [];
    // Vectors alone miss a short fact inside a long passage, so words are matched as well.
    const words = searchWords(query);
    const rows = await this.prisma.client.studioChunk.findMany({
      where,
      take: MAX_SCANNED_PASSAGES,
      include: { document: { select: { name: true } } },
    });
    return rows
      .map((row) => ({
        chunkId: row.id,
        documentId: row.documentId,
        documentName: row.document.name,
        page: row.page,
        text: row.text,
        score: cosine(vector, row.embedding),
        coverage: wordCoverage(words, row.text),
      }))
      .filter((r) => r.score >= MIN_SCORE || r.coverage >= MIN_WORD_COVERAGE)
      .sort((a, b) => b.score + b.coverage - (a.score + a.coverage))
      .slice(0, TOP_PASSAGES)
      .map(({ coverage: _, ...passage }) => passage);
  }

  /**
   * Excerpts of stored citations, checked against what the reader may see NOW: a deleted or
   * no-longer-shared source keeps its number but shows nothing.
   */
  async citations(principal: SessionPrincipal, refs: CitationRef[]): Promise<CitationDto[]> {
    if (!refs.length) return [];
    const rows = await this.prisma.client.studioChunk.findMany({
      where: {
        id: { in: refs.map((r) => r.chunkId) },
        workspaceId: principal.workspaceId,
        document: readableBy(principal),
      },
      include: { document: { select: { name: true } } },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return refs.map((ref, i) => {
      const row = byId.get(ref.chunkId);
      return row
        ? toCitation(i + 1, {
            chunkId: row.id,
            documentId: row.documentId,
            documentName: row.document.name,
            page: row.page,
            text: row.text,
          })
        : { index: i + 1, documentId: null, documentName: null, page: null, excerpt: null };
    });
  }
}

export function toCitation(index: number, source: Omit<Retrieved, 'score'>): CitationDto {
  const excerpt = source.text.length > EXCERPT_CHARS ? `${source.text.slice(0, EXCERPT_CHARS)}…` : source.text;
  return { index, documentId: source.documentId, documentName: source.documentName, page: source.page, excerpt };
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    left += x * x;
    right += y * y;
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}
