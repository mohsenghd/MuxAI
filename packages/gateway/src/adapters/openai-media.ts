// OpenAI image and transcription endpoints. Shapes checked 2026-12-23 against
//   https://developers.openai.com/api/reference/resources/images/methods/generate
//   https://developers.openai.com/api/reference/resources/images/methods/edit
//   https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create
// Speech is left out: OpenAI's speech models shut down on 2027-01-06. Video is left out: the Videos API
// was shut down on 2026-09-24.
//
// Usage is counted in images and seconds, because those are the units reserved before the call. The
// token counts these endpoints also report are not used.
import { emptyUsage } from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  CanonicalMediaResult,
  MediaFile,
  UpstreamContext,
} from '@muxai/contracts';
import {
  classify,
  isRecord,
  jsonPost,
  malformed,
  MAX_JSON_BODY,
  notOffered,
  openCall,
  parseJson,
  readLimited,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';

/** Ten large images in base64. */
const MAX_IMAGE_BODY = 256 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export async function openAiMedia(
  req: CanonicalMediaRequest,
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
  headersFor: (ctx: UpstreamContext) => Record<string, string>,
): Promise<CanonicalMediaResult> {
  if (req.type === 'speech' || req.type === 'video') {
    throw notOffered(`This provider does not offer: ${req.type}.`, `no ${req.type} endpoint`);
  }
  const call = openCall(ctx, config);
  const headers = headersFor(ctx);
  const usage = { ...emptyUsage('provider'), requests: 1 };
  try {
    if (req.type === 'transcription') {
      const form = new FormData();
      form.set('model', ctx.upstreamModel);
      form.set('file', blobOf(req.audio), nameOf(req.audio));
      form.set('response_format', 'json');
      if (req.language) form.set('language', req.language);
      const response = await call.send('/audio/transcriptions', {
        method: 'POST',
        headers,
        body: form,
      });
      const body = parseJson(await readLimited(response, MAX_JSON_BODY));
      if (!isRecord(body) || typeof body.text !== 'string') throw malformed('no transcript');
      const reported =
        isRecord(body.usage) && body.usage.type === 'duration' ? body.usage.seconds : null;
      return {
        files: [],
        text: body.text,
        usage: {
          ...usage,
          audioSeconds:
            typeof reported === 'number' && reported >= 0 ? reported : req.durationSeconds,
        },
        demo: false,
      };
    }

    const response = await call.send(...imageCall(req, ctx, headers));
    const body = parseJson(await readLimited(response, MAX_IMAGE_BODY));
    const data = isRecord(body) && Array.isArray(body.data) ? (body.data as unknown[]) : [];
    const files = data.flatMap((item): MediaFile[] =>
      isRecord(item) && typeof item.b64_json === 'string'
        ? [toFile(Buffer.from(item.b64_json, 'base64'))]
        : [],
    );
    // Result URLs are not followed: they lead to hosts the operator has not configured.
    if (files.length === 0) throw malformed('no image data');
    return { files, usage: { ...usage, images: files.length }, demo: false };
  } catch (error) {
    throw classify(error, call.deadline);
  }
}

function imageCall(
  req: Extract<CanonicalMediaRequest, { type: 'image' }>,
  ctx: UpstreamContext,
  headers: Record<string, string>,
): [string, RequestInit] {
  const fields = {
    model: ctx.upstreamModel,
    prompt: req.prompt,
    n: req.count,
    ...(req.size === undefined ? {} : { size: req.size }),
  };
  if (!req.source) return ['/images/generations', jsonPost(headers, fields)];
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
  form.append('image[]', blobOf(req.source), nameOf(req.source));
  if (req.mask) form.set('mask', blobOf(req.mask), nameOf(req.mask));
  return ['/images/edits', { method: 'POST', headers, body: form }];
}

const blobOf = (file: MediaFile): Blob =>
  new Blob([new Uint8Array(file.data)], { type: file.mediaType });

function nameOf(file: MediaFile): string {
  const extension = EXTENSIONS[file.mediaType.split(';')[0]?.trim() ?? ''];
  if (!extension) {
    throw notOffered('This file type is not supported for this model.', 'unknown media type');
  }
  return `input.${extension}`;
}

/** By signature: the format is the provider's choice. Unknown content is refused. */
function toFile(data: Buffer): MediaFile {
  const mediaType =
    data.readUIntBE(0, Math.min(4, data.length || 1)) === 0x89504e47
      ? 'image/png'
      : data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
        ? 'image/jpeg'
        : data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
          ? 'image/webp'
          : null;
  if (!mediaType) throw malformed('unknown image format');
  return { data: new Uint8Array(data), mediaType };
}
