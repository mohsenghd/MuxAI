// Deterministic sample value for a JSON Schema. Covers the subset tools and structured outputs
// commonly use; anything unknown becomes a string.

const MAX_DEPTH = 8;
/** Bounds the work a recursive, branching schema can cause. */
const MAX_NODES = 2_000;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const FORMATS: Record<string, string> = {
  'date-time': '2026-01-01T00:00:00Z',
  date: '2026-01-01',
  time: '00:00:00Z',
  email: 'demo@example.com',
  uri: 'https://example.com/',
  uuid: '00000000-0000-4000-8000-000000000000',
  ipv4: '192.0.2.1',
};

/** Properties that carry the user's intent receive the prompt instead of a placeholder. */
const PROMPT_LIKE = /^(q|query|question|search|input|text|prompt|expression)$/i;

export function sampleFromSchema(schema: unknown, prompt: string): unknown {
  return sample(schema, { root: schema, nodes: 0 }, prompt, '', 0);
}

interface Walk {
  root: unknown;
  nodes: number;
}

function sample(schema: unknown, walk: Walk, prompt: string, name: string, depth: number): unknown {
  if (!isRecord(schema)) return 'demo';
  walk.nodes += 1;
  if (depth > MAX_DEPTH || walk.nodes > MAX_NODES) return null;
  if (typeof schema.$ref === 'string')
    return sample(resolve(schema.$ref, walk.root), walk, prompt, name, depth + 1);
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ('default' in schema) return schema.default;
  const branch = [schema.anyOf, schema.oneOf, schema.allOf].find(
    (b) => Array.isArray(b) && b.length > 0,
  );
  if (Array.isArray(branch) && !schema.properties)
    return sample(branch[0], walk, prompt, name, depth + 1);

  const declared: unknown = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== 'null')
    : schema.type;
  const type = declared ?? (schema.properties ? 'object' : schema.items ? 'array' : 'string');
  switch (type) {
    case 'object': {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [
          key,
          sample(value, walk, prompt, key, depth + 1),
        ]),
      );
    }
    case 'array': {
      const length = Math.min(
        typeof schema.minItems === 'number' ? Math.max(1, schema.minItems) : 1,
        10,
      );
      return Array.from({ length }, () => sample(schema.items, walk, prompt, name, depth + 1));
    }
    case 'integer':
    case 'number': {
      const step = type === 'integer' ? 1 : 0.5;
      if (typeof schema.minimum === 'number')
        return type === 'integer' ? Math.ceil(schema.minimum) : schema.minimum;
      if (typeof schema.exclusiveMinimum === 'number') {
        return (
          (type === 'integer' ? Math.floor(schema.exclusiveMinimum) : schema.exclusiveMinimum) +
          step
        );
      }
      if (typeof schema.maximum === 'number') {
        return Math.min(1, type === 'integer' ? Math.floor(schema.maximum) : schema.maximum);
      }
      return 1;
    }
    case 'boolean':
      return true;
    case 'null':
      return null;
    default: {
      if (typeof schema.format === 'string' && FORMATS[schema.format])
        return FORMATS[schema.format];
      let text = PROMPT_LIKE.test(name) && prompt ? prompt.slice(0, 500) : 'demo response';
      if (typeof schema.minLength === 'number')
        text = text.padEnd(Math.min(schema.minLength, 1_000), '.');
      if (typeof schema.maxLength === 'number') text = text.slice(0, schema.maxLength);
      return text;
    }
  }
}

function resolve(ref: string, root: unknown): unknown {
  if (!ref.startsWith('#')) return undefined;
  let node: unknown = root;
  for (const segment of ref.slice(1).split('/').filter(Boolean)) {
    if (!isRecord(node)) return undefined;
    node = node[segment.replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  return node;
}
