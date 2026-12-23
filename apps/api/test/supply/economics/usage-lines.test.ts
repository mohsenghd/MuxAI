// The usage query may be made faster, never different: the figures of closed months come from it.
//
// `usage-lines.expected.json` holds what the query returned for this data before it was rewritten for
// heavy months (P2-11; `account-usage.service.ts` as of commit 1560f43). It was written by this test
// with that version in place and RECORD_USAGE_LINES=1. Never record it again to make a change pass.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccountUsageService,
  type UsageLine,
} from '../../../src/domains/supply/economics/account-usage.service.ts';
import { startSupplyHarness, type SupplyHarness } from './harness.ts';
import { ACCOUNTS, CASES, FROM, store, TO, type Case } from './usage-lines.data.ts';

const FILE = new URL('./usage-lines.expected.json', import.meta.url);
const ROLLBACK = new Error('nothing of this is kept');
const plain = (lines: UsageLine[]): unknown =>
  JSON.parse(
    JSON.stringify(lines, (_, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  );

let h: SupplyHarness;
beforeAll(async () => {
  h = await startSupplyHarness();
});
afterAll(async () => {
  await h.close();
});

/** What the query says about these cases alone; they are gone again afterwards. */
async function linesOf(cases: readonly Case[], accounts: readonly string[] | null) {
  let lines: unknown;
  await h.prisma
    .$transaction(async (tx) => {
      await store(tx, cases);
      lines = plain(await h.app.get(AccountUsageService).lines(tx, accounts, FROM, TO));
      throw ROLLBACK;
    })
    .catch((error: unknown) => {
      if (error !== ROLLBACK) throw error;
    });
  return lines;
}

async function results(): Promise<Record<string, unknown>> {
  const found: Record<string, unknown> = {
    'all cases, every account': await linesOf(CASES, null),
    'all cases, two accounts': await linesOf(CASES, ACCOUNTS.slice(0, 2)),
  };
  for (const account of ACCOUNTS) found[`all cases, ${account}`] = await linesOf(CASES, [account]);
  for (const entry of CASES.filter(({ name }) => !name.startsWith('generated')))
    found[entry.name] = await linesOf([entry], null);
  return found;
}

describe('usage lines', () => {
  it('are what they were before the query was made faster', async () => {
    const found = await results();
    if (process.env['RECORD_USAGE_LINES'] === '1')
      writeFileSync(FILE, `${JSON.stringify(found, null, 1)}\n`);
    const expected = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(found)).toEqual(Object.keys(expected));
    for (const [name, lines] of Object.entries(expected)) expect(found[name], name).toEqual(lines);
  });
});
