// HTTP DTOs of AI Studio (`/api/studio/*`). File owner: SOL.
// Session cookie auth; state-changing requests need the CSRF header. Every resource is scoped to
// the workspace AND the user of the session: anyone else's id answers 404.
// Studio always spends the member's subscription allowance, never the workspace wallet.
//
//   GET    /api/studio/context                              -> { data: StudioContextDto }
//   GET    /api/studio/conversations?cursor&limit           -> ApiPage<ConversationDto>
//   POST   /api/studio/conversations                        CreateConversation -> { data: ConversationDto }
//   GET    /api/studio/conversations/:id                    -> { data: ConversationDetailDto }
//   PATCH  /api/studio/conversations/:id                    UpdateConversation -> { data: ConversationDto }
//   DELETE /api/studio/conversations/:id                    -> { data: { id } }  (hard delete, files too)
//   POST   /api/studio/conversations/:id/messages           SendMessage -> SSE
//   POST   /api/studio/conversations/:id/regenerate         Regenerate -> SSE
//   POST   /api/studio/conversations/:id/attachments        multipart "file" -> { data: AttachmentDto }
//   DELETE /api/studio/attachments/:id                      -> { data: { id } }  (unsent only)
//   POST   /api/studio/temporary/messages                   TemporaryChat -> SSE  (nothing is stored)
//   POST   /api/studio/playground/estimate                  PlaygroundRequest -> { data: { maxCost } }
//   POST   /api/studio/playground/run                       PlaygroundRequest -> SSE  (not stored)
//   GET    /api/studio/assistants                           -> { data: AssistantDto[] }
//   POST   /api/studio/assistants                           AssistantInput -> { data: AssistantDto }
//   PUT    /api/studio/assistants/:id                       AssistantInput -> { data: AssistantDto }
//   DELETE /api/studio/assistants/:id                       -> { data: { id } }
//   GET    /api/studio/documents                            -> { data: DocumentDto[] }
//   POST   /api/studio/documents?visibility=                multipart "file" -> { data: DocumentDto }
//   PATCH  /api/studio/documents/:id                        UpdateDocument -> { data: DocumentDto }
//   POST   /api/studio/documents/:id/retry                  -> { data: DocumentDto }
//   GET    /api/studio/documents/:id/download               -> { data: DownloadLinkDto }
//   DELETE /api/studio/documents/:id                        -> { data: { id } }  (file and passages too)
//   GET    /api/studio/media/models                         -> { data: MediaModelDto[] }  (empty = unavailable)
//   POST   /api/studio/media/estimate                       MediaRequestInput -> { data: { maxCost } }
//   GET    /api/studio/media/jobs?operation=                -> { data: MediaJobDto[] }
//   POST   /api/studio/media/jobs                           MediaRequestInput -> { data: MediaJobDto }
//   POST   /api/studio/media/transcriptions?model&language  multipart "file" (WAV) -> { data: MediaJobDto }
//   POST   /api/studio/media/image-edits                    multipart ImageEdit fields, then "file" -> MediaJobDto
//   POST   /api/studio/media/jobs/:id/cancel                -> { data: MediaJobDto }
//   DELETE /api/studio/media/jobs/:id                       -> { data: { id } }  (files too)
//   GET    /api/studio/media/jobs/:id/files/:index?inline   -> { data: DownloadLinkDto }
//   POST   /api/studio/compare/estimate                     CompareEstimate -> { data: CompareEstimateDto }
//   POST   /api/studio/compare/run                          PlaygroundRequest -> SSE  (one model per call,
//                                                           so each has its own reservation and stop)
//
// SSE: each frame is `event: <type>\ndata: <StudioStreamEvent as JSON>\n\n`. Order:
//   started, then any of delta | reasoning | tool_call, then usage? and exactly one of
//   finish | error. Failures before the first output are NOT streamed: they are ordinary JSON
//   error responses with their HTTP status (codes are the upper-cased gateway codes, with
//   `details.billingCode`, `details.resetAt`, `details.retryAfterSeconds` where they apply).
//   Stop: the client aborts the request; the server keeps what was generated as PARTIAL.
import { z } from 'zod';
import type { ListedModel } from '../gateway.ts';
import type { PlanTool } from '../billing.ts';
import { positiveUsdAmountInputSchema } from '../money.ts';
import type { ModelDto } from './gateway.ts';
import type { MuxaiMode } from './common.ts';

export const MAX_PROMPT_CHARS = 100_000;
export const MAX_SYSTEM_CHARS = 20_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_EXTRACTED_CHARS = 200_000;
export const ATTACHMENT_EXTENSIONS = ['txt', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'webp'] as const;

const modelId = z.string().min(1).max(200);
const prompt = z.string().max(MAX_PROMPT_CHARS);
const systemText = z.string().max(MAX_SYSTEM_CHARS);

export const visibilitySchema = z.enum(['PRIVATE', 'WORKSPACE']);
export type Visibility = z.infer<typeof visibilitySchema>;

export const ASSISTANT_TOOLS = ['knowledge_search', 'calculator'] as const;
export type AssistantTool = (typeof ASSISTANT_TOOLS)[number];
export const MAX_ASSISTANT_STEPS = 8;
export const MAX_ASSISTANT_DOCUMENTS = 20;

/** Used to create and to replace an assistant. */
export const assistantInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(''),
  instructions: systemText.default(''),
  model: modelId,
  temperature: z.number().min(0).max(2).nullable().default(null),
  maxOutputTokens: z.number().int().min(1).max(32_000).nullable().default(null),
  tools: z
    .array(z.enum(ASSISTANT_TOOLS))
    .max(ASSISTANT_TOOLS.length)
    .refine((t) => new Set(t).size === t.length, 'each tool once')
    .default([]),
  /** Documents searched by knowledge_search; empty searches everything the member may read. */
  documentIds: z.array(z.string().min(1).max(64)).max(MAX_ASSISTANT_DOCUMENTS).default([]),
  /** Model calls one answer may take. */
  maxSteps: z.number().int().min(1).max(MAX_ASSISTANT_STEPS).default(4),
  /** Most one answer may cost in model calls (USD string); null = no limit beyond the allowance. */
  maxCostPerRun: positiveUsdAmountInputSchema.nullable().default(null),
  visibility: visibilitySchema.default('PRIVATE'),
});
export type AssistantInput = z.infer<typeof assistantInputSchema>;

export const updateDocumentSchema = z.object({ visibility: visibilitySchema });
export type UpdateDocument = z.infer<typeof updateDocumentSchema>;

export interface DownloadLinkDto {
  url: string;
  expiresAt: string;
}

export const MAX_MEDIA_PROMPT_CHARS = 4_000;
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const mediaPrompt = z.string().trim().min(1).max(MAX_MEDIA_PROMPT_CHARS);
const size = z.string().regex(/^\d{2,4}x\d{2,4}$/);

/** What a model supports is read from its `MediaModelDto`; the gateway enforces it. */
export const mediaRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('image'), model: modelId, prompt: mediaPrompt, count: z.number().int().min(1).max(10).default(1), size: size.optional() }),
  z.object({ type: z.literal('speech'), model: modelId, text: mediaPrompt, voice: z.string().max(64).optional() }),
  z.object({ type: z.literal('video'), model: modelId, prompt: mediaPrompt, durationSeconds: z.number().int().min(1).max(600), size: size.optional() }),
]);
export type MediaRequestInput = z.infer<typeof mediaRequestSchema>;

export const MAX_EDIT_IMAGE_BYTES = 5 * 1024 * 1024;
/** Text fields of the image edit upload; they precede the file in the multipart body. */
export const imageEditSchema = z.object({
  model: modelId,
  prompt: mediaPrompt,
  count: z.coerce.number().int().min(1).max(10).default(1),
  size: size.optional(),
});
export type ImageEdit = z.infer<typeof imageEditSchema>;

/** Query of the transcription upload. */
export const transcriptionQuerySchema = z.object({
  model: modelId,
  language: z.enum(['fa', 'en']).optional(),
});
export type TranscriptionQuery = z.infer<typeof transcriptionQuerySchema>;

export type MediaOperationName = 'image' | 'speech' | 'transcription' | 'video';

export interface MediaModelDto {
  id: string;
  displayName: string;
  operations: MediaOperationName[];
  sizes: string[];
  voices: string[];
  maxCount: number;
  maxDurationSeconds: number | null;
  /** An image model that can change an uploaded picture. */
  imageEdit: boolean;
  demo: boolean;
  /** Set when no source may or can serve the model in Studio now. */
  unavailable?: ListedModel['unavailable'];
}

export type MediaJobStatus = 'QUEUED' | 'RUNNING' | 'COMPLETE' | 'FAILED' | 'CANCELLED';

export interface MediaJobDto {
  id: string;
  operation: MediaOperationName;
  model: string;
  prompt: string;
  status: MediaJobStatus;
  /** 0 to 100. */
  progress: number;
  /** The result came from the local demo provider. */
  demo: boolean;
  files: { index: number; name: string; mediaType: string; size: number }[];
  /** Transcription result. */
  text: string | null;
  errorCode: string | null;
  charged: string | null;
  createdAt: string;
}

export const createConversationSchema = z.object({
  model: modelId,
  /** The assistant answering in this conversation; its model and instructions apply. */
  assistantId: z.string().min(1).max(64).optional(),
  title: z.string().trim().max(120).optional(),
  systemInstructions: systemText.optional(),
});
export type CreateConversation = z.infer<typeof createConversationSchema>;

export const updateConversationSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    model: modelId.optional(),
    systemInstructions: systemText.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'nothing to update');
export type UpdateConversation = z.infer<typeof updateConversationSchema>;

export const sendMessageSchema = z
  .object({
    text: prompt,
    attachmentIds: z.array(z.string().min(1).max(64)).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    model: modelId.optional(),
  })
  .refine((v) => v.text.trim().length > 0 || (v.attachmentIds?.length ?? 0) > 0, 'empty message');
export type SendMessage = z.infer<typeof sendMessageSchema>;

export const regenerateSchema = z.object({ model: modelId.optional() });
export type Regenerate = z.infer<typeof regenerateSchema>;

export const temporaryChatSchema = z.object({
  model: modelId,
  systemInstructions: systemText.optional(),
  /** The whole history, held by the browser only. The last entry is the new user message. */
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), text: prompt.min(1) }))
    .min(1)
    .max(400)
    .refine((m) => m[m.length - 1]?.role === 'user', 'the last message must be from the user'),
});
export type TemporaryChat = z.infer<typeof temporaryChatSchema>;

export const playgroundToolSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  description: z.string().max(1_000).optional(),
  /** JSON Schema of the arguments object. */
  parameters: z.record(z.string(), z.unknown()),
});
export type PlaygroundTool = z.infer<typeof playgroundToolSchema>;

export const playgroundResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({ type: z.literal('json_schema'), schema: z.record(z.string(), z.unknown()) }),
]);
export type PlaygroundResponseFormat = z.infer<typeof playgroundResponseFormatSchema>;

export const playgroundRequestSchema = z.object({
  model: modelId,
  system: systemText.optional(),
  prompt: prompt.min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
  responseFormat: playgroundResponseFormatSchema.optional(),
  tools: z.array(playgroundToolSchema).max(16).optional(),
});
export type PlaygroundRequest = z.infer<typeof playgroundRequestSchema>;

export const MAX_COMPARE_MODELS = 3;

export const compareEstimateSchema = z.object({
  models: z
    .array(modelId)
    .min(1)
    .max(MAX_COMPARE_MODELS)
    .refine((ids) => new Set(ids).size === ids.length, 'each model once'),
  system: systemText.optional(),
  prompt: prompt.min(1),
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
});
export type CompareEstimate = z.infer<typeof compareEstimateSchema>;

export interface CompareEstimateDto {
  /** `maxCost` is null when that model would be refused; `errorCode` says why. */
  models: { model: string; maxCost: string | null; errorCode: string | null }[];
  /** Sum of the maximum costs of the models that can run. */
  total: string;
}

export type StudioMessageStatus = 'STREAMING' | 'COMPLETE' | 'PARTIAL' | 'ERROR';
export type AttachmentStatus = 'EXTRACTED' | 'NEEDS_OCR' | 'IMAGE' | 'FAILED';

export interface StudioUsageDto {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** 'estimated' when the provider did not report usage. */
  source: 'provider' | 'estimated' | 'unknown';
}

export interface AttachmentDto {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  status: AttachmentStatus;
  createdAt: string;
}

export interface CitationDto {
  /** The number the answer cites as [n]. */
  index: number;
  /** Null when the source was deleted or is no longer shared with the reader. */
  documentId: string | null;
  documentName: string | null;
  page: number | null;
  excerpt: string | null;
}

export interface AssistantStepDto {
  tool: string;
  ok: boolean;
  /** Search: number of excerpts found. Calculator: the calculation or why it failed. */
  summary: string;
}

export interface AssistantDto {
  id: string;
  name: string;
  description: string;
  instructions: string;
  model: string;
  temperature: number | null;
  maxOutputTokens: number | null;
  tools: AssistantTool[];
  maxSteps: number;
  maxCostPerRun: string | null;
  visibility: Visibility;
  /** Attached documents the reader may see. */
  documents: { id: string; name: string }[];
  canManage: boolean;
  createdAt: string;
}

export type DocumentStatus = 'PENDING' | 'PROCESSING' | 'READY' | 'NEEDS_OCR' | 'FAILED';

export interface DocumentDto {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  visibility: Visibility;
  status: DocumentStatus;
  errorCode: string | null;
  chunkCount: number;
  /** Indexed with demo embeddings. */
  demo: boolean;
  canManage: boolean;
  createdAt: string;
}

export interface ChatMessageDto {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reasoning: string | null;
  status: StudioMessageStatus;
  model: string | null;
  demo: boolean;
  usage: StudioUsageDto | null;
  /** USD string; null when the charge of this answer is not known here (see usage reports). */
  charged: string | null;
  errorCode: string | null;
  /** Older messages that were not sent to the model for this answer (context window). */
  omittedMessages: number;
  finishReason: string | null;
  /** Sources given to the assistant for this answer. */
  citations: CitationDto[];
  steps: AssistantStepDto[];
  attachments: AttachmentDto[];
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  model: string;
  systemInstructions: string | null;
  assistantId: string | null;
  createdAt: string;
  lastMessageAt: string;
}

export interface ConversationDetailDto extends ConversationDto {
  messages: ChatMessageDto[];
  /** Uploaded but not yet sent. */
  pendingAttachments: AttachmentDto[];
}

export type StudioModelDto = Pick<
  ModelDto,
  'id' | 'displayName' | 'capabilities' | 'contextWindow' | 'maxOutputTokens' | 'prices' | 'demo'
> &
  Pick<ListedModel, 'unavailable'>;

export interface StudioAllowanceDto {
  planName: string;
  limit: string;
  consumed: string;
  reserved: string;
  remaining: string;
  resetAt: string;
  expiresAt: string;
}

export interface StudioContextDto {
  mode: MuxaiMode;
  /** Chat models this member may use (workspace, member and plan restrictions applied). */
  models: StudioModelDto[];
  allowance: StudioAllowanceDto | null;
  /** Why `allowance` is null. */
  /** Plan features the seat may use (PLAN_TOOLS); empty without a seat. */
  tools: PlanTool[];
  allowanceUnavailable: 'NO_ACTIVE_SUBSCRIPTION' | 'ALLOWANCE_UNAVAILABLE' | null;
}

export type StudioStreamEvent =
  | {
      type: 'started';
      /** All three ids are null for temporary and playground requests. */
      conversationId: string | null;
      userMessageId: string | null;
      messageId: string | null;
      model: string;
      demo: boolean;
      /** Older history messages not sent because they did not fit the model's context window. */
      omittedMessages: number;
    }
  | { type: 'delta'; text: string }
  /** A tool an assistant used. Assistant answers may also send several cumulative `usage` events. */
  | { type: 'step'; step: AssistantStepDto }
  | { type: 'citations'; citations: CitationDto[] }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: StudioUsageDto; charged: string | null }
  | { type: 'finish'; reason: string; status: StudioMessageStatus }
  | { type: 'error'; code: string; message: string; details: Record<string, unknown> };
