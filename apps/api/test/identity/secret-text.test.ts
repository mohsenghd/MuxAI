// The one rule for text that people type (operator notes, reasons, names), as two lists.
import { createHash, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { OperatorTextPipe } from '../../src/common/http/operator-text.pipe.ts';
import { looksLikeSecret } from '../../src/common/security/secret-text.ts';

const HEX = '0123456789abcdef0123456789abcdef';

/** 32 bytes that look random and are the same in every run. */
const fixedBytes = (name: string) =>
  createHash('sha256').update(`muxai secret-text corpus 1: ${name}`).digest();
const fixedUuid = (name: string) =>
  fixedBytes(name)
    .toString('hex')
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-a$4-$5');

it.each([
  ['a key of the synthetic supplier', `syn_somebody_${HEX}`],
  ['the same inside a sentence', `use syn_somebody_${HEX} for it`],
  ['another one', 'syn_nobody_0123456789abcdef'],
  ['sk-', 'sk-hunter2secrethunter2secret'],
  ['sk-proj-', 'key is sk-proj-Ab12Cd34Ef56Gh78Ij90'],
  ['sk-ant-', 'sk-ant-api03-AbCdEfGhIjKlMnOp'],
  ['Google', 'AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'],
  ['GitHub', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'],
  ['Slack', 'xoxb-123456789012-abcdefghijkl'],
  ['AWS', 'AKIAIOSFODNN7EXAMPLE'],
  ['a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJodW50ZXIyIn0.c2lnbmF0dXJl'],
  ['a private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIE'],
  ['an authorization header', 'Authorization: Bearer abcdefghijklmnop'],
  ['Bearer with a token', 'Bearer hunter2secrethunter2secret'],
  ['Basic with a login', 'Basic dXNlcjpwYXNz'],
  ['a labelled token', 'Token: a1b2c3d4e5f6'],
  ['a labelled key', 'key=9f8e7d6c5b4a'],
  ['a labelled password', 'password: hunter2secret'],
  ['a labelled password in Persian', 'رمز: hunter2secret'],
  ['a login in an address', 'https://user:hunter2@example.test/path'],
  ['a login of an account list', 'someone@example.test:hunter2secret'],
  ['a cookie', 'Cookie: auth=hunter2secret'],
  ['a session', 'sessionid=hunter2secret'],
  ['cookies without a label', 'theme=dark; auth=abcdef0123456789'],
  ['a synthetic key made of a UUID', 'syn_b279ae4b-c019-4d8a-acf2-cf9af93d51f4'],
  ['a key behind a UUID', `b279ae4b-c019-4d8a-acf2-cf9af93d51f4_${HEX}`],
  ['a bare hexadecimal key', `it is ${HEX}`],
  ['a bare mixed key', 'Zk3jQ8vT1mN6xR4bW9cY2dF7gH5pL0sA'],
  ['a bare key with few capitals', 'NTgd+touoNDyznTZtdgu30ypw/hXhdsWhtrmfRZcx3w='],
])('refuses %s', (_, text) => {
  expect(looksLikeSecret(text)).toBe(true);
});

const encodings = (key: Buffer) => [
  key.toString('hex'),
  key.toString('base64'),
  key.toString('base64url'),
];
const missed = (keys: Iterable<Buffer>) => {
  const texts: string[] = [];
  for (const key of keys)
    texts.push(...encodings(key).filter((text) => !looksLikeSecret(`new key ${text} from today`)));
  return texts;
};

// The rule judges by shape, so a few random keys get through: measured 3 of 2,000,000. This corpus
// is the same in every run; a rule that lets more of it through is worse.
it('refuses the keys of a fixed corpus in the usual encodings', () => {
  const corpus = Array.from({ length: 100_000 }, (_, n) => fixedBytes(`key ${n}`));
  expect(missed(corpus)).toHaveLength(0);
});

// New keys every time, to measure the rule after a change. Not part of `pnpm test`; in apps/api:
//   SECRET_SWEEP=1000000 pnpm exec vitest run test/identity/secret-text.test.ts
const sweep = Number(process.env.SECRET_SWEEP ?? 0);
it.runIf(sweep > 0)('random sweep', { timeout: 600_000 }, () => {
  const count = missed(
    (function* () {
      for (let n = 0; n < sweep; n += 1) yield randomBytes(32);
    })(),
  ).length;
  console.warn(`missed ${count} of ${sweep * 3} texts from ${sweep} random keys`);
  expect(count / sweep).toBeLessThan(1 / 100_000);
});

it.each([
  'Basic subscription renewal',
  'Basic SubscriptionRenewal',
  'PK-2026-0000001234567',
  'pk-2026-0000001234567',
  'Token: 12345 (bank slip)',
  'Key: see the contract, page 4',
  'Bearer instruments are not accepted',
  'Bearer INV-2026-000123',
  'Token allowance raised to 1000000 per month',
  'API keys are in the password manager; ask the finance team for the token.',
  'The password was changed by the supplier',
  'IR22 0000 0000 0000 0000 0000 01',
  'IR220000000000000000000001',
  '0000-1111-2222-3333',
  '0000111122223333',
  'TRX 140309281234567890',
  'SWIFT ABCDIRTHXXX, invoice INV-2026-000123',
  'INV-2026-000123/DE-2026-Q4/ACC-00017/PO-2291',
  'واریز کارت به کارت، شماره پیگیری 123456789012',
  'sk-learn-based-classifier-plan',
  'syn-enterprise-monthly-plan',
  'muxai-enterprise-plan-2026-q1-v2-eu3-west1',
  'SyntheticEnterprisePlan2026ForNewCustomers',
  'claude-sonnet-4-5-20250929',
  'https://supplier.example/contracts/2026/Q1/renewal-2.pdf',
  'left side=A, right side=B',
  '2026-12-23T00:00:00.000Z',
  'SYNTHETIC-DEMO-AGREEMENT',
  'duplicate of cmjz4k2x90001v8d7h3g5t6r1',
  'refund for req_lWfSInYfyy-IXDAF1H1fQAii',
  'account b279ae4b-c019-4d8a-acf2-cf9af93d51f4',
  'model_b279ae4b-c019-4d8a-acf2-cf9af93d51f4',
  'Plan_b279ae4b-c019-4d8a-acf2-cf9af93d51f4',
])('accepts %s', (text) => {
  expect(looksLikeSecret(text)).toBe(false);
});

it('accepts identifiers with a prefix', () => {
  for (let n = 0; n < 500; n += 1)
    expect(
      looksLikeSecret(
        `provider-${fixedUuid(`a${n}`)} model_${fixedUuid(`b${n}`)} acct-${fixedUuid(`c${n}`).slice(0, 8)}`,
      ),
    ).toBe(false);
});

it('names the field and lets identifiers be random', () => {
  const schema = z.object({
    accountIds: z.array(z.string()).optional(),
    idempotencyKey: z.string().optional(),
    allowedModels: z.union([z.string(), z.array(z.string())]).optional(),
    payee: z.object({ note: z.string() }).optional(),
  });
  const pipe = new OperatorTextPipe(schema);
  const refusal = (body: object) => {
    try {
      pipe.transform(body);
      return null;
    } catch (error) {
      return error;
    }
  };
  const random = fixedBytes('identifier').toString('hex').slice(0, 32);
  expect(refusal({ accountIds: [`ws_${random}`], idempotencyKey: random })).toBeNull();
  expect(refusal({ allowedModels: [`model_${random}`] })).toBeNull();
  for (const [body, field] of [
    [{ allowedModels: ['x', `syn_somebody_${HEX}`] }, 'allowedModels.1'],
    // One text is no list of identifiers.
    [{ allowedModels: `model_${random}` }, 'allowedModels'],
    [{ accountIds: ['x', `syn_somebody_${HEX}`] }, 'accountIds.1'],
    [{ payee: { note: `ws ${random}` } }, 'payee.note'],
  ] as const) {
    const error = refusal(body);
    expect(error).toMatchObject({ code: 'SECRET_NOT_ALLOWED', details: { field } });
    expect(JSON.stringify(error)).not.toContain(random);
  }
});
