// JavaScript with the built-in fetch (Node 18 or newer). Set MUXAI_API_KEY (and MUXAI_API_URL).
const api = process.env.MUXAI_API_URL ?? 'http://127.0.0.1:4000';
const key = process.env.MUXAI_API_KEY;
if (!key) throw new Error('set MUXAI_API_KEY');

const post = (path, body) =>
  fetch(`${api}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const body = {
  model: 'muxai-demo-small',
  messages: [{ role: 'user', content: 'Say hello. [[demo:tokens=20]]' }],
  max_tokens: 50,
};
const reply = await (await post('/v1/chat/completions', body)).json();
console.log(reply.choices[0].message.content);
console.log(reply.usage.prompt_tokens, 'in,', reply.usage.completion_tokens, 'out');

const stream = await post('/v1/chat/completions', { ...body, stream: true });
let buffered = '';
const decoder = new TextDecoder();
for await (const chunk of stream.body) {
  buffered += decoder.decode(chunk, { stream: true });
  const lines = buffered.split('\n');
  buffered = lines.pop();
  for (const line of lines) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    process.stdout.write(JSON.parse(line.slice(6)).choices[0]?.delta.content ?? '');
  }
}
process.stdout.write('\n');

const refused = await post('/v1/chat/completions', { ...body, model: 'no-such-model' });
console.log(refused.status, (await refused.json()).error.code);
