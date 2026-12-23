import { formatNanoUsd } from '@muxai/contracts';
import type { AttachmentDto, ChatMessageDto, ConversationDto, StudioUsageDto } from '@muxai/contracts';
import type { StudioAttachment, StudioConversation, StudioMessage } from '@muxai/database';

export function toConversationDto(row: StudioConversation): ConversationDto {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    systemInstructions: row.systemInstructions,
    createdAt: row.createdAt.toISOString(),
    lastMessageAt: row.lastMessageAt.toISOString(),
  };
}

export function toAttachmentDto(row: StudioAttachment): AttachmentDto {
  return {
    id: row.id,
    name: row.name,
    mediaType: row.mediaType,
    size: row.size,
    status: row.textStatus,
    createdAt: row.createdAt.toISOString(),
  };
}

export function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) =>
      typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '',
    )
    .join('');
}

function usageOf(row: StudioMessage): StudioUsageDto | null {
  if (row.inputTokens === null || row.outputTokens === null) return null;
  return {
    inputTokens: row.inputTokens,
    cachedInputTokens: row.cachedInputTokens ?? 0,
    cacheWriteTokens: row.cacheWriteTokens ?? 0,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens ?? 0,
    source: row.usageSource === 'provider' || row.usageSource === 'estimated' ? row.usageSource : 'unknown',
  };
}

export function toMessageDto(row: StudioMessage & { attachments: StudioAttachment[] }): ChatMessageDto {
  return {
    id: row.id,
    role: row.role === 'USER' ? 'user' : 'assistant',
    text: textOf(row.content),
    reasoning: row.reasoning,
    status: row.status,
    model: row.model,
    demo: row.demo,
    usage: usageOf(row),
    charged: row.chargedNanoUsd === null ? null : formatNanoUsd(row.chargedNanoUsd),
    errorCode: row.errorCode,
    finishReason: row.finishReason,
    attachments: row.attachments.map(toAttachmentDto),
    createdAt: row.createdAt.toISOString(),
  };
}
