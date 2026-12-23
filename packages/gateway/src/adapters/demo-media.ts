// Deterministic placeholder media, generated locally without a model: an image and a video that
// carry the word DEMO in their pixels, a tone sequence, and a fixed transcript. The results are also
// marked `demo: true`.
import { deflateSync } from 'node:zlib';
import { emptyUsage } from '@muxai/contracts';
import type { CanonicalMediaRequest, CanonicalMediaResult, MediaFile } from '@muxai/contracts';
import { encodeDemoVideo } from './demo-video.ts';

const SAMPLE_RATE = 16_000;
const CHARS_PER_SECOND = 15;

export function demoMedia(req: CanonicalMediaRequest, prompt: string): CanonicalMediaResult {
  const usage = { ...emptyUsage('provider'), requests: 1 };
  switch (req.type) {
    case 'image': {
      const [width, height] = dimensions(req.size ?? '1024x1024');
      const label = req.source ? 'DEMO EDIT' : 'DEMO';
      const files = Array.from({ length: req.count }, (_, i): MediaFile => ({
        data: png(width, height, label, hash(`${prompt}#${i}`)),
        mediaType: 'image/png',
      }));
      return { files, usage: { ...usage, images: req.count }, demo: true };
    }
    case 'speech': {
      const seconds = Math.max(1, Math.ceil(prompt.length / CHARS_PER_SECOND));
      const base = req.voice === 'demo-high' ? 440 : 220;
      return {
        files: [{ data: wav(prompt, seconds, base), mediaType: 'audio/wav' }],
        usage: { ...usage, audioSeconds: seconds },
        demo: true,
      };
    }
    case 'transcription':
      return {
        files: [],
        text:
          req.language === 'fa'
            ? '[نمایشی] این متن ثابت است و محتوای فایل صوتی شما نیست؛ هیچ مدلی فراخوانی نشد.'
            : '[DEMO] This is fixed text, not the content of your recording. No model was called.',
        usage: { ...usage, audioSeconds: req.durationSeconds },
        demo: true,
      };
    case 'video': {
      const [width, height] = dimensions(req.size ?? '320x192');
      const seconds = Math.ceil(req.durationSeconds);
      const tint = hash(prompt);
      return {
        files: [
          {
            data: encodeDemoVideo(width, height, seconds, (x, y, frame) =>
              isLabel('DEMO', x, y, width, height)
                ? 235
                : y > height - 12 && x < (width * (frame + 1)) / seconds
                  ? 180
                  : 40 + ((x + y + (tint % 64)) % 64),
            ),
            mediaType: 'video/mp4',
          },
        ],
        usage: { ...usage, videoSeconds: seconds },
        demo: true,
      };
    }
  }
}

function dimensions(size: string): [number, number] {
  const [width = 0, height = 0] = size.split('x').map(Number);
  return [width, height];
}

function hash(text: string): number {
  let value = 0x811c9dc5;
  for (const char of text) value = Math.imul(value ^ (char.codePointAt(0) ?? 0), 0x01000193);
  return value >>> 0;
}

// ---------- Label ----------

/** 5x7 glyphs, one number per row, most significant bit on the left. */
const GLYPHS: Record<string, readonly number[]> = {
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  I: [14, 4, 4, 4, 4, 4, 14],
  T: [31, 4, 4, 4, 4, 4, 4],
};

/** Whether the pixel belongs to the centred label, which fills about 80 % of the width. */
function isLabel(label: string, x: number, y: number, width: number, height: number): boolean {
  const columns = label.length * 6 - 1;
  const cell = Math.max(1, Math.floor(Math.min((width * 0.8) / columns, (height * 0.6) / 7)));
  const column = Math.floor((x - (width - columns * cell) / 2) / cell);
  const row = Math.floor((y - (height - 7 * cell) / 2) / cell);
  if (column < 0 || column >= columns || row < 0 || row >= 7) return false;
  const bits = GLYPHS[label[Math.floor(column / 6)] ?? '']?.[row] ?? 0;
  return column % 6 < 5 && ((bits >> (4 - (column % 6))) & 1) === 1;
}

// ---------- PNG ----------

function png(width: number, height: number, label: string, seed: number): Uint8Array {
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  const from = [seed & 127, (seed >> 7) & 127, (seed >> 14) & 127];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const white = isLabel(label, x, y, width, height);
      for (let c = 0; c < 3; c += 1) {
        pixels[y * stride + 1 + x * 3 + c] = white
          ? 255
          : (from[c] ?? 0) + Math.floor(90 * (c === 1 ? x / width : y / height));
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', header),
      pngChunk(
        'tEXt',
        Buffer.from('Comment\0MuxAI demo placeholder; no AI model was called', 'latin1'),
      ),
      pngChunk('IDAT', deflateSync(pixels, { level: 6 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------- WAV ----------

/** One soft tone per half second, chosen by the text. Obviously not speech. */
function wav(text: string, seconds: number, base: number): Uint8Array {
  const samples = seconds * SAMPLE_RATE;
  const out = Buffer.alloc(44 + samples * 2);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write('WAVEfmt ', 8, 'latin1');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(samples * 2, 40);
  const note = SAMPLE_RATE / 2;
  const seed = hash(text);
  for (let i = 0; i < samples; i += 1) {
    const index = Math.floor(i / note);
    const step = (seed >>> (index % 28)) & 7;
    const envelope = Math.sin((Math.PI * (i % note)) / note);
    const value = Math.sin((2 * Math.PI * base * 2 ** (step / 12) * i) / SAMPLE_RATE);
    out.writeInt16LE(Math.round(value * envelope * 6_000), 44 + i * 2);
  }
  return new Uint8Array(out);
}
