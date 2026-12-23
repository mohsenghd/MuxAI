// Arithmetic for assistants: a small recursive-descent parser. Nothing is evaluated as code.
const MAX_LENGTH = 500;
const MAX_DEPTH = 32;

/** Digits and operators as people type them, also in Persian and Arabic. */
function normalize(expression: string): string {
  return expression
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replaceAll('٫', '.')
    .replaceAll('٬', '')
    .replaceAll('×', '*')
    .replaceAll('÷', '/')
    .replace(/\s+/g, '');
}

export function calculate(expression: string): number {
  if (expression.length > MAX_LENGTH) throw new Error('The expression is too long');
  const tokens = normalize(expression).match(/\d+(?:\.\d+)?|[-+*/^()%]|./g) ?? [];
  let at = 0;
  let depth = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];

  const primary = (): number => {
    const token = take();
    if (token === '(') {
      if (++depth > MAX_DEPTH) throw new Error('The expression is nested too deeply');
      const value = sum();
      if (take() !== ')') throw new Error('A parenthesis is not closed');
      depth -= 1;
      return value;
    }
    if (token === undefined || !/^\d/.test(token)) throw new Error('This is not an arithmetic expression');
    return Number(token);
  };
  const unary = (): number => {
    if (peek() === '-' || peek() === '+') {
      if (++depth > MAX_DEPTH) throw new Error('The expression is nested too deeply');
      const sign = take() === '-' ? -1 : 1;
      const value = sign * unary();
      depth -= 1;
      return value;
    }
    const base = primary();
    if (peek() !== '^') return base;
    take();
    return base ** unary();
  };
  const product = (): number => {
    let value = unary();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const operator = take();
      const right = unary();
      value = operator === '*' ? value * right : operator === '/' ? value / right : value % right;
    }
    return value;
  };
  const sum = (): number => {
    let value = product();
    while (peek() === '+' || peek() === '-') value = take() === '+' ? value + product() : value - product();
    return value;
  };

  const value = sum();
  if (at !== tokens.length) throw new Error('This is not an arithmetic expression');
  if (!Number.isFinite(value)) throw new Error('The result is not a finite number');
  return Number(value.toPrecision(15));
}
