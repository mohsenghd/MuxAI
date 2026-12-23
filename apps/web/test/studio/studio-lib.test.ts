import type { PlaygroundRequest } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import { buildExample, EXAMPLE_LANGUAGES, toChatCompletionsBody } from '../../src/features/studio/examples.ts';
import { createSseParser } from '../../src/features/studio/sse.ts';

const input: PlaygroundRequest = {
  model: 'muxai-demo-small',
  system: "It's a test",
  prompt: 'سلام',
  temperature: 0,
  maxOutputTokens: 64,
  responseFormat: { type: 'json_schema', schema: { type: 'object', additionalProperties: false } },
  tools: [{ name: 'lookup', parameters: { type: 'object' } }],
};

describe('API examples', () => {
  it('mirror the settings in the public request shape', () => {
    expect(toChatCompletionsBody(input)).toMatchObject({
      model: 'muxai-demo-small',
      temperature: 0,
      max_completion_tokens: 64,
      response_format: { type: 'json_schema', json_schema: { name: 'response' } },
      tools: [{ type: 'function', function: { name: 'lookup' } }],
    });
  });

  it.each(EXAMPLE_LANGUAGES)('%s uses the /v1 endpoint and no literal key', (language) => {
    const code = buildExample(language, input, 'http://localhost:4000');
    expect(code).toContain('http://localhost:4000/v1');
    expect(code).toContain('MUXAI_API_KEY');
    expect(code).not.toMatch(/mux_[A-Za-z0-9]/);
  });

  it('escapes quotes for the shell and writes Python literals', () => {
    expect(buildExample('curl', input, 'x')).toContain("It'\\''s a test");
    expect(buildExample('python', input, 'x')).toContain('"additionalProperties": False');
  });
});

describe('stream parser', () => {
  it('reassembles frames split across chunks', () => {
    const seen: unknown[] = [];
    const feed = createSseParser((event) => seen.push(event));
    feed('event: delta\ndata: {"type":"delta",');
    feed('"text":"a"}\n\nevent: delta\ndata: {"type":"delta","text":"b"}\n\n');
    expect(seen).toEqual([
      { type: 'delta', text: 'a' },
      { type: 'delta', text: 'b' },
    ]);
  });
});
