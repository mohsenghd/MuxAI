// The wire behaviour of one profile on the shared OpenAI-compatible transport, against a local
// mock: success, stream, timeout, refused key, rate limit, malformed answer.
import { readFileSync } from 'node:fs';
import type { CanonicalStreamEvent, SupplierProfile, UpstreamContext } from '@muxai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenAiCompatibleAdapter, UpstreamError } from '../../src/index.ts';
import { applyErrorRules } from '../../src/supply/parsers/errors.ts';
import { USAGE_READERS } from '../../src/supply/parsers/usage.ts';
import { drain, request, textOf } from '../helpers.ts';
import { chunk, DONE, startMockUpstream } from '../mock-upstream.ts';
import type { MockStep, MockUpstream } from '../mock-upstream.ts';

export const fixture = (from: string, name: string): string =>
  readFileSync(new URL(`./${from}/fixtures/${name}`, import.meta.url), 'utf8');

export const FAKE_KEY = 'fake-key-not-a-secret';

export interface WireCase {
  profile: SupplierProfile;
  completion: Record<string, unknown>;
  usage: Record<string, number>;
  /** The usage as this seller places it at the end of a stream. */
  lastSteps: (usage: unknown) => MockStep[];
  rateLimit: Record<string, unknown>;
}

export function wireContract({ profile, completion, usage, lastSteps, rateLimit }: WireCase): void {
  describe(`${profile.id} on the wire`, () => {
    let upstream: MockUpstream;
    beforeAll(async () => {
      upstream = await startMockUpstream();
    });
    afterAll(() => upstream.close());

    const adapter = createOpenAiCompatibleAdapter({
      mode: 'demo',
      chatPath: profile.chatPath,
      readUsage: USAGE_READERS[profile.usage.parser],
      readError: (answer, error) => applyErrorRules(profile.errors, answer, error),
    });
    const context = (timeoutMs = 2_000): UpstreamContext => ({
      providerId: 'p',
      routeId: 'r',
      baseUrl: upstream.baseUrl,
      upstreamModel: profile.models[0]!.upstreamModel,
      credentials: { apiKey: FAKE_KEY },
      options: {},
      timeoutMs,
      requestId: 'req',
    });
    const chat = (timeoutMs?: number) => drain(adapter.chat(request(), context(timeoutMs)));
    const failure = (events: CanonicalStreamEvent[]): UpstreamError => {
      const last = events.at(-1);
      if (last?.type !== 'error' || !(last.error instanceof UpstreamError))
        throw new Error('no error');
      return last.error;
    };
    const usageOf = (events: CanonicalStreamEvent[]) =>
      events.find((event) => event.type === 'usage')?.usage;

    it('reads a plain answer and sends the key as a bearer token', async () => {
      upstream.enqueue({ json: completion });
      const events = await chat();
      expect(textOf(events)).toBe('Hello');
      expect(usageOf(events)).toMatchObject(usage);
      const sent = upstream.requests.at(-1)!;
      expect(sent.path.endsWith(profile.chatPath)).toBe(true);
      expect(sent.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    });

    it('reads a stream and its usage', async () => {
      upstream.enqueue({
        steps: [
          chunk({ content: 'Hel' }),
          chunk({ content: 'lo' }),
          ...lastSteps(completion.usage),
          DONE,
        ],
      });
      const events = await chat();
      expect(textOf(events)).toBe('Hello');
      expect(usageOf(events)).toMatchObject(usage);
      expect(upstream.requests.at(-1)!.body.stream_options).toEqual({ include_usage: true });
    });

    it('gives up after its timeout', async () => {
      upstream.enqueue({ steps: [{ hang: true }] });
      expect(failure(await chat(100)).code).toBe('upstream_timeout');
    });

    it('classifies a refused key without echoing anything', async () => {
      upstream.enqueue({
        status: 401,
        json: {
          error: {
            message: `bad ${FAKE_KEY}`,
            type: 'incorrect_api_key_error',
            code: 'invalid_api_key',
          },
        },
      });
      const error = failure(await chat());
      expect(error.failureClass).toBe('AUTHENTICATION');
      expect(JSON.stringify([error.message, error.details])).not.toContain(FAKE_KEY);
    });

    it('classifies a rate limit and keeps the wait', async () => {
      upstream.enqueue({ status: 429, headers: { 'retry-after': '7' }, json: rateLimit });
      const error = failure(await chat());
      expect(error.failureClass).toBe('CAPACITY_UNAVAILABLE');
      expect(error.attemptResult).toBe('rate_limited');
      expect(error.details.retryAfterSeconds).toBe(7);
    });

    it('reports a malformed answer and a stream that ends early', async () => {
      upstream.enqueue({ json: { object: 'something else' } });
      expect(failure(await chat()).code).toBe('upstream_error');
      upstream.enqueue({ steps: [{ raw: 'data: {not json\n\n' }] });
      expect(failure(await chat()).code).toBe('upstream_error');
      upstream.enqueue({ steps: [chunk({ content: 'Hel' })] });
      expect(failure(await chat()).code).toBe('upstream_error');
    });
  });
}
