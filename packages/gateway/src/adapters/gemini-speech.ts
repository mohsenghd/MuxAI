// Text to speech with the Gemini 3.8 TTS models. Shapes checked 2026-12-23 against
//   https://aistudio.google.com/docs/speech-generation?generate-content=true
//   https://docs.cloud.google.com/gemini/platform/models/text-to-speech/migration-guide
// A unary 3.8 request answers with a complete WAV file. Older models answer with raw samples and are refused.
import { emptyUsage } from '@muxai/contracts';
import type {
  CanonicalMediaRequest,
  CanonicalMediaResult,
  UpstreamContext,
} from '@muxai/contracts';
import {
  classify,
  isRecord,
  jsonPost,
  malformed,
  notOffered,
  openCall,
  parseJson,
  readLimited,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';

/** More than an hour of speech in base64. */
const MAX_BODY = 256 * 1024 * 1024;
/** The voice of the documented sample; the request needs one. */
const DEFAULT_VOICE = 'Kore';

export async function geminiSpeech(
  req: CanonicalMediaRequest,
  ctx: UpstreamContext,
  config: HttpAdapterConfig,
  headersFor: (ctx: UpstreamContext) => Record<string, string>,
): Promise<CanonicalMediaResult> {
  if (req.type !== 'speech') {
    throw notOffered(`This provider does not offer: ${req.type}.`, `no ${req.type} endpoint`);
  }
  const call = openCall(ctx, config);
  try {
    const model = encodeURIComponent(ctx.upstreamModel.replace(/^models\//, ''));
    const response = await call.send(
      `/models/${model}:generateContent`,
      jsonPost(headersFor(ctx), {
        contents: [{ role: 'user', parts: [{ text: req.text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { voice: req.voice ?? DEFAULT_VOICE } },
        },
      }),
    );
    const body = parseJson(await readLimited(response, MAX_BODY));
    const data = Buffer.from(inlineData(body), 'base64');
    // Seconds are the unit reserved before the call; the token counts are not used.
    const usage = { ...emptyUsage('provider'), audioSeconds: wavSeconds(data), requests: 1 };
    return {
      files: [{ data: new Uint8Array(data), mediaType: 'audio/wav' }],
      usage,
      demo: false,
    };
  } catch (error) {
    throw classify(error, call.deadline);
  }
}

function inlineData(body: unknown): string {
  const candidate: unknown =
    isRecord(body) && Array.isArray(body.candidates) ? body.candidates[0] : null;
  const content = isRecord(candidate) && isRecord(candidate.content) ? candidate.content : {};
  for (const part of Array.isArray(content.parts) ? (content.parts as unknown[]) : []) {
    if (isRecord(part) && isRecord(part.inlineData) && typeof part.inlineData.data === 'string')
      return part.inlineData.data;
  }
  throw malformed('no audio data');
}

/** Length of a PCM WAV file, from the bytes that are there rather than from what the header claims. */
export function wavSeconds(file: Buffer): number {
  const tag = (at: number): string => file.toString('latin1', at, at + 4);
  if (file.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw malformed('not a WAV file');
  let bytesPerSecond = 0;
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    const start = at + 8;
    if (tag(at) === 'fmt ' && start + 12 <= file.length)
      bytesPerSecond = file.readUInt32LE(start + 8);
    if (tag(at) === 'data' && bytesPerSecond > 0)
      return Math.min(size, file.length - start) / bytesPerSecond;
    at = start + size + (size % 2);
  }
  throw malformed('WAV file without audio');
}
