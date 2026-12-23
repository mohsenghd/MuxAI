// Copyable code for the public OpenAI-compatible endpoint, mirroring the playground settings.
// The key is always a placeholder read from the environment; no real key ever appears here.
import type { PlaygroundRequest } from '@muxai/contracts';

export const EXAMPLE_LANGUAGES = ['curl', 'powershell', 'python', 'javascript'] as const;
export type ExampleLanguage = (typeof EXAMPLE_LANGUAGES)[number];

export function toChatCompletionsBody(input: PlaygroundRequest): Record<string, unknown> {
  const { responseFormat: format } = input;
  return {
    model: input.model,
    messages: [
      ...(input.system?.trim() ? [{ role: 'system', content: input.system }] : []),
      { role: 'user', content: input.prompt },
    ],
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxOutputTokens !== undefined ? { max_completion_tokens: input.maxOutputTokens } : {}),
    ...(format?.type === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
    ...(format?.type === 'json_schema'
      ? { response_format: { type: 'json_schema', json_schema: { name: 'response', schema: format.schema } } }
      : {}),
    ...(input.tools?.length ? { tools: input.tools.map((tool) => ({ type: 'function', function: tool })) } : {}),
  };
}

function python(value: unknown, indent = 0): string {
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value !== 'object') return JSON.stringify(value);
  const pad = ' '.repeat(indent + 4);
  const end = ' '.repeat(indent);
  if (Array.isArray(value)) {
    return value.length ? `[\n${value.map((v) => `${pad}${python(v, indent + 4)},`).join('\n')}\n${end}]` : '[]';
  }
  const entries = Object.entries(value);
  return entries.length
    ? `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${python(v, indent + 4)},`).join('\n')}\n${end}}`
    : '{}';
}

export function buildExample(language: ExampleLanguage, input: PlaygroundRequest, apiUrl: string): string {
  const base = `${apiUrl}/v1`;
  const body = toChatCompletionsBody(input);
  const json = JSON.stringify(body, null, 2);
  switch (language) {
    case 'curl':
      return [
        `curl ${base}/chat/completions \\`,
        '  -H "Authorization: Bearer $MUXAI_API_KEY" \\',
        '  -H "Content-Type: application/json" \\',
        `  -d '${json.replaceAll("'", "'\\''")}'`,
      ].join('\n');
    case 'powershell':
      return [
        "$body = @'",
        json,
        "'@",
        `Invoke-RestMethod -Method Post -Uri "${base}/chat/completions" \``,
        '  -Headers @{ Authorization = "Bearer $env:MUXAI_API_KEY" } `',
        '  -ContentType "application/json; charset=utf-8" `',
        '  -Body ([Text.Encoding]::UTF8.GetBytes($body))',
      ].join('\n');
    case 'python':
      return [
        'import os',
        'from openai import OpenAI',
        '',
        `client = OpenAI(base_url="${base}", api_key=os.environ["MUXAI_API_KEY"])`,
        '',
        'response = client.chat.completions.create(',
        ...Object.entries(body).map(([key, value]) => `    ${key}=${python(value, 4)},`),
        ')',
        'print(response.choices[0].message)',
      ].join('\n');
    case 'javascript':
      return [
        "import OpenAI from 'openai';",
        '',
        `const client = new OpenAI({ baseURL: '${base}', apiKey: process.env.MUXAI_API_KEY });`,
        '',
        `const response = await client.chat.completions.create(${json});`,
        'console.log(response.choices[0].message);',
      ].join('\n');
  }
}
