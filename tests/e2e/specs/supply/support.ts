// Helpers of the Supply specs. The stack comes from ../../supply-stack.mjs. Owner: ATLAS.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { totpCode, totpStep } from '../../../../apps/api/src/common/security/totp.ts';
import { syntheticControl } from '../../../fixtures/synthetic-supplier/src/client.ts';
import { apiUrl, expect, Session } from '../workflows/support.ts';

export { apiUrl, expect, test, USERS, type Translate } from '../workflows/support.ts';
export { Session, totpCode, totpStep };

export function fromBase32(text: string): Buffer {
  const bits = [...text.replace(/[\s=]/g, '').toUpperCase()]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run node tests/e2e/supply-stack.mjs`);
  return value;
}

export const json = <T>(file: string) => JSON.parse(readFileSync(file, 'utf8')) as T;

/** Rows of this run's own database (only reads, except where a test says why). */
export async function query<T = Record<string, unknown>>(
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const { Client } = createRequire(path.join(root, 'package.json'))('pg');
  const client = new Client({ connectionString: env('E2E_DATABASE_URL') });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows as T[];
  } finally {
    await client.end();
  }
}

export const supplier = () =>
  syntheticControl(env('E2E_SUPPLIER_URL'), process.env.E2E_SUPPLIER_TOKEN || undefined);

export const operators = () =>
  json<Record<string, { email: string; password: string }>>(env('E2E_OPERATORS_FILE'));

const dataset = () =>
  json<{ workspaces: { apiKey: { secret: string } }[] }>(env('E2E_DATASET_FILE'));

export const NAMES = {
  agreement: 'Synthetic demo agreement (local fixture)',
  sharedPool: 'Synthetic demo shared pool',
  account: 'Synthetic shared account 1',
} as const;

/** A request of a customer on the public API, served by the synthetic supplier. */
export async function chat(content = 'Supply suite request.') {
  const response = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${dataset().workspaces[0]!.apiKey.secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'synthetic-chat-small',
      messages: [{ role: 'user', content }],
      max_tokens: 40,
      stream: true,
    }),
  });
  const headers = [...response.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
  return { status: response.status, text: await response.text(), headers };
}

export async function served(content?: string): Promise<void> {
  const answer = await chat(content);
  expect(answer.status, answer.text).toBe(200);
  expect(answer.text).toContain('[DONE]');
}

/** A change through the operator's own session, for set-up and clean-up. */
export async function call<T = Record<string, unknown>>(
  page: Page,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  data?: unknown,
): Promise<{ status: number; data: T; text: string }> {
  const me = await page.request.get(`${apiUrl}/api/me`);
  const token = ((await me.json()) as { data: { csrfToken: string } }).data.csrfToken;
  const response = await page.request.fetch(`${apiUrl}${url}`, {
    method,
    headers: { 'x-muxai-csrf': token, origin: env('E2E_BASE_URL') },
    ...(data === undefined ? {} : { data }),
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = (JSON.parse(text) as { data: unknown }).data;
  } catch {
    body = undefined;
  }
  return { status: response.status(), data: body as T, text };
}

export const SUPPLY = '/api/admin/supply';

export async function findId(
  page: Page,
  list: string,
  name: string,
  field = 'name',
): Promise<string> {
  const rows = (await call<Record<string, string>[]>(page, 'GET', `${SUPPLY}/${list}?limit=100`))
    .data;
  const found = rows.find((row) => row[field] === name);
  expect(found, `${list}: ${name}`).toBeTruthy();
  return found!.id!;
}
