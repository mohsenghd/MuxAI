import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { CanonicalMediaRequest, UpstreamContext } from '@muxai/contracts';
import {
  assertMediaSupported,
  createDemoAdapter,
  estimateMedia,
  executeMedia,
} from '../src/index.ts';
import { route } from './helpers.ts';

const ctx: UpstreamContext = {
  providerId: 'p',
  routeId: 'r',
  baseUrl: 'demo://local',
  upstreamModel: 'demo',
  credentials: {},
  options: {},
  timeoutMs: 5_000,
  requestId: 'req',
};
const run = (request: CanonicalMediaRequest) => createDemoAdapter().media!(request, ctx);

describe('demo media', () => {
  it('draws a PNG of the requested size, the same for the same prompt', async () => {
    const request = {
      type: 'image',
      model: 'm',
      prompt: 'a',
      count: 2,
      size: '64x32',
    } as const;
    const { files, demo, usage } = await run(request);
    expect(demo).toBe(true);
    expect(usage).toMatchObject({ images: 2, requests: 1, source: 'provider' });
    const png = Buffer.from(files[0]!.data);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([64, 32]);
    const at = png.indexOf('IDAT');
    const pixels = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
    expect(pixels).toHaveLength(32 * (64 * 3 + 1));
    expect(files[1]!.data).not.toEqual(files[0]!.data);
    expect((await run(request)).files).toEqual(files);
  });

  it('writes a WAV as long as the usage it reports', async () => {
    const { files, usage } = await run({ type: 'speech', model: 'm', text: 'x'.repeat(40) });
    const wav = Buffer.from(files[0]!.data);
    expect(wav.readUInt32LE(40) / wav.readUInt32LE(28)).toBe(usage.audioSeconds);
    expect(wav).toHaveLength(44 + wav.readUInt32LE(40));
  });

  it('writes an MP4 whose sample table points at the pictures', async () => {
    const { files } = await run({ type: 'video', model: 'm', prompt: 'v', durationSeconds: 3 });
    const mp4 = Buffer.from(files[0]!.data);
    const chunk = mp4.readUInt32BE(mp4.indexOf('stco') + 12);
    expect(chunk).toBe(mp4.indexOf('mdat') + 4);
    let at = chunk;
    for (let i = 0; i < 3; i += 1) {
      const size = mp4.readUInt32BE(mp4.indexOf('stsz') + 16 + i * 4);
      expect(mp4.readUInt32BE(at)).toBe(size - 4);
      expect(mp4[at + 4]).toBe(0x65); // IDR picture
      at += size;
    }
    expect(at).toBe(mp4.length);
  });
});

describe('cancelled media calls', () => {
  const cancel = async (prompt: string) => {
    const abort = new AbortController();
    const { events, attempts } = executeMedia({
      request: { type: 'image', model: 'm', prompt, count: 1 },
      routes: [route('r', { providerKind: 'demo' })],
      adapters: new Map([['demo', createDemoAdapter()]]),
      requestId: 'req',
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 20);
    for await (const event of events) expect(event.type).not.toBe('media');
    return attempts;
  };

  it('records what the adapter knows was billed, and nothing it does not know', async () => {
    expect(await cancel('[[demo:latency=5000]]')).toMatchObject([
      { result: 'aborted', reachedProvider: true, usage: { images: 0, source: 'provider' } },
    ]);
    expect(await cancel('[[demo:stall]]')).toMatchObject([{ result: 'aborted', usage: null }]);
  });
});

describe('media rules', () => {
  const image = { type: 'image', model: 'm', prompt: 'a', count: 1 } as const;
  it.each<[string, CanonicalMediaRequest, object | null, string]>([
    ['no media model', image, null, 'capability_unsupported'],
    ['other operation', image, { operations: ['video'] }, 'capability_unsupported'],
    ['unlisted size', { ...image, size: '1x1' }, { operations: ['image'] }, 'invalid_request'],
    [
      'edit without support',
      { ...image, source: { data: new Uint8Array(1), mediaType: 'image/png' } },
      { operations: ['image'] },
      'capability_unsupported',
    ],
    ['empty prompt', { ...image, prompt: ' ' }, { operations: ['image'] }, 'invalid_request'],
    [
      'too long',
      { type: 'video', model: 'm', prompt: 'a', durationSeconds: 11 },
      { operations: ['video'], maxDurationSeconds: 10 },
      'invalid_request',
    ],
  ])('refuses: %s', (_name, request, support, code) => {
    expect(() => assertMediaSupported(request, support as never)).toThrow(
      expect.objectContaining({ code }),
    );
  });

  it('reserves at least what the demo provider reports', async () => {
    for (const length of [1, 14, 100, 3_000]) {
      const request = { type: 'speech', model: 'm', text: 'x'.repeat(length) } as const;
      const { usage } = await run(request);
      expect(estimateMedia(request).audioSeconds).toBeGreaterThanOrEqual(usage.audioSeconds);
    }
  });
});
