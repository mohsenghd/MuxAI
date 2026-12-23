// The official OpenAI SDK pointed at MuxAI: only the base URL and the key change.
// From the repository root: node tests/examples/openai-sdk.mjs
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: `${process.env.MUXAI_API_URL ?? 'http://127.0.0.1:4000'}/v1`,
  apiKey: process.env.MUXAI_API_KEY,
});
const request = {
  model: 'muxai-demo-small',
  messages: [{ role: 'user', content: 'Say hello. [[demo:tokens=20]]' }],
  max_tokens: 50,
};

const reply = await client.chat.completions.create(request);
console.log(reply.choices[0].message.content);
console.log(reply.usage.total_tokens, 'tokens');

for await (const chunk of await client.chat.completions.create({ ...request, stream: true })) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
process.stdout.write('\n');

const embedding = await client.embeddings.create({ model: 'muxai-demo-embed', input: 'invoice rules', encoding_format: 'float' });
console.log('dimensions:', embedding.data[0].embedding.length);

try {
  await client.chat.completions.create({ ...request, model: 'no-such-model' });
} catch (error) {
  console.log(error.status, error.code);
}
