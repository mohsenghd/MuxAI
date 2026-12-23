// What a media request needs from a model, and the upper bound of what it may use.
import { emptyUsage, GatewayError } from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  MediaSupport,
  NormalizedUsage,
  UsageEstimate,
} from '@muxai/contracts';
import type { CapabilityName } from './requirements.ts';

const MAX_PROMPT_CHARS = 32_000;
const MAX_SPEECH_CHARS = 10_000;
/** Slow speech; a higher figure would let the audio exceed the reservation. */
const SLOWEST_CHARS_PER_SECOND = 5;

const CAPABILITY = {
  image: 'image',
  speech: 'audio',
  transcription: 'audio',
  video: 'video',
} as const satisfies Record<CanonicalMediaRequest['type'], CapabilityName>;

export const mediaCapability = (request: CanonicalMediaRequest): CapabilityName =>
  CAPABILITY[request.type];

const invalid = (message: string, param: string): GatewayError =>
  new GatewayError('invalid_request', message, { param });
const unsupported = (message: string, capability: string): GatewayError =>
  new GatewayError('capability_unsupported', message, { capability, param: 'model' });

/** Throws GatewayError unless the model supports exactly what is asked for. */
export function assertMediaSupported(
  request: CanonicalMediaRequest,
  support: MediaSupport | null,
): void {
  if (!support?.operations.includes(request.type)) {
    throw unsupported(`The requested model does not support: ${request.type}.`, request.type);
  }
  if (request.type === 'image' || request.type === 'video') {
    assertText(request.prompt, MAX_PROMPT_CHARS, 'prompt');
    // A model without a size list has not been described, so a size cannot be checked or priced.
    if (request.size !== undefined && !support.sizes?.includes(request.size)) {
      throw invalid(
        `Unsupported size. Supported: ${support.sizes?.join(', ') || 'none can be chosen'}.`,
        'size',
      );
    }
  }
  switch (request.type) {
    case 'image': {
      const max = support.maxCount ?? 1;
      if (!Number.isInteger(request.count) || request.count < 1 || request.count > max) {
        throw invalid(`The number of images must be between 1 and ${max}.`, 'count');
      }
      if (request.mask && !request.source) throw invalid('A mask needs a source image.', 'mask');
      if (request.source && !support.imageEdit) {
        throw unsupported('The requested model does not support image editing.', 'image_edit');
      }
      return;
    }
    case 'speech':
      assertText(request.text, MAX_SPEECH_CHARS, 'text');
      if (request.voice !== undefined && !support.voices?.includes(request.voice)) {
        throw invalid('Unknown voice for this model.', 'voice');
      }
      return;
    case 'transcription':
      if (request.audio.data.length === 0) throw invalid('The audio file is empty.', 'audio');
      assertDuration(request.durationSeconds, support);
      return;
    case 'video':
      assertDuration(request.durationSeconds, support);
  }
}

function assertText(text: string, max: number, param: string): void {
  if (text.trim() === '') throw invalid('The text must not be empty.', param);
  if (text.length > max) throw invalid(`The text may have at most ${max} characters.`, param);
}

function assertDuration(seconds: number, support: MediaSupport): void {
  const max = support.maxDurationSeconds;
  if (!Number.isFinite(seconds) || seconds <= 0 || (max !== undefined && seconds > max)) {
    throw invalid(
      `The duration must be above 0${max === undefined ? '' : ` and at most ${max}`} seconds.`,
      'durationSeconds',
    );
  }
}

/** Upper bound to reserve. */
export function estimateMedia(request: CanonicalMediaRequest): UsageEstimate {
  const none = { inputTokens: 0, maxOutputTokens: 0 };
  switch (request.type) {
    case 'image':
      return { ...none, images: request.count };
    case 'speech':
      return {
        ...none,
        audioSeconds: Math.ceil(request.text.length / SLOWEST_CHARS_PER_SECOND) + 1,
      };
    case 'transcription':
      return { ...none, audioSeconds: Math.ceil(request.durationSeconds) };
    case 'video':
      return { ...none, videoSeconds: Math.ceil(request.durationSeconds) };
  }
}

/**
 * Stands in for usage the provider did not report. Everything but speech is known from the request;
 * for speech the reserved upper bound is used and marked as estimated.
 */
export function fallbackMediaUsage(request: CanonicalMediaRequest): NormalizedUsage {
  const { images = 0, audioSeconds = 0, videoSeconds = 0 } = estimateMedia(request);
  return { ...emptyUsage('estimated'), images, audioSeconds, videoSeconds, requests: 1 };
}
