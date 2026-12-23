// Fails when a money amount is typed as `number` or money code reaches for floating point.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { NanoUsd } from '@muxai/contracts';

const root = path.resolve(import.meta.dirname, '..', '..', '..');
const sourceDirs = [
  path.join(root, 'packages', 'billing', 'src'),
  path.join(root, 'apps', 'api', 'src', 'domains', 'billing'),
  path.join(root, 'apps', 'api', 'src', 'domains', 'supply', 'economics'),
];

const MONEY_NAME =
  /(amount|price|cost|charge|charged|released|reserved|available|credit|revenue|profit|balance|remaining|toman|nano|usd|landed)/i;
/** Names that match MONEY_NAME but hold ratios, counts or identifiers. */
const NOT_MONEY_NAME = /(bps|count|tokens|ms|id|seconds|position)$/i;
const FORBIDDEN_CALLS = new Set(['parseFloat', 'Number', 'parseInt']);

export function findViolations(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2023, true);
  const lines = source.split('\n');
  const violations: string[] = [];
  const report = (node: ts.Node, message: string) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line;
    if (lines[line]?.includes('// non-money:')) return;
    violations.push(`${fileName}:${String(line + 1)} ${message}`);
  };
  const mentionsNumber = (type: ts.TypeNode | undefined): boolean => {
    if (!type) return false;
    if (type.kind === ts.SyntaxKind.NumberKeyword) return true;
    if (ts.isUnionTypeNode(type)) return type.types.some(mentionsNumber);
    if (ts.isArrayTypeNode(type)) return mentionsNumber(type.elementType);
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node)) &&
      node.name &&
      mentionsNumber(node.type)
    ) {
      const name = node.name.getText();
      if (MONEY_NAME.test(name) && !NOT_MONEY_NAME.test(name)) {
        report(node, `"${name}" looks like money but is typed number`);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (
        FORBIDDEN_CALLS.has(callee) ||
        callee.startsWith('Math.') ||
        callee.endsWith('.toFixed')
      ) {
        report(node, `${callee}() in money code`);
      }
    }
    if (ts.isNumericLiteral(node) && node.getText().includes('.')) {
      report(node, `fractional literal ${node.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return violations;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => path.join(dir, name));
}

describe('money is never a number', () => {
  it('detects violations (the guard itself works)', () => {
    const bad = [
      'function charge(amount: number) { return amount; }',
      'interface P { unitPrice: number | null }',
      'const x = parseFloat("1");',
      'const y = Math.round(3);',
      'const z = 0.4;',
    ];
    for (const source of bad) expect(findViolations('bad.ts', source), source).toHaveLength(1);
    expect(findViolations('ok.ts', 'const amount: bigint = 1n; const taxBps: number = 5;')).toEqual(
      [],
    );
  });

  it('finds none in the billing sources', () => {
    const files = sourceDirs.flatMap(filesUnder);
    expect(files.length).toBeGreaterThan(5);
    expect(
      files.flatMap((f) => findViolations(path.relative(root, f), readFileSync(f, 'utf8'))),
    ).toEqual([]);
  });

  it.each([
    ['billing', 'billing.prisma'],
    ['supply economics', 'supply-economics.prisma'],
  ])('has no floating-point or decimal column in the %s schema', (_name, file) => {
    const schema = readFileSync(
      path.join(root, 'packages', 'database', 'prisma', 'schema', file),
      'utf8',
    );
    expect(schema).not.toMatch(/\b(Float|Decimal)\b/);
    const intColumns = [...schema.matchAll(/^\s+(\w+)\s+Int\??\s/gm)].map((m) => m[1] ?? '');
    expect(intColumns.filter((n) => MONEY_NAME.test(n) && !NOT_MONEY_NAME.test(n))).toEqual([]);
  });

  it('rejects a number at the type level', () => {
    // @ts-expect-error a number is not a NanoUsd
    const wrong: NanoUsd = 1;
    expect(typeof wrong).toBe('number');
  });
});
