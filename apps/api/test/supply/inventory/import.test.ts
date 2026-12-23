import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  SupplyAccountDto,
  SupplyBulkResultDto,
  SupplyImportResultDto,
  SupplyPoolDto,
} from '@muxai/contracts';
import { parseCsv, readCell, writeCsv } from '../../../src/domains/supply/inventory/csv.ts';
import {
  activeAccount,
  approved,
  BASE,
  newAccount,
  startInventory,
  unique,
  type Inventory,
} from './harness.ts';

describe('csv', () => {
  it('reads quotes, line breaks, CRLF, a BOM and trailing commas', () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, ""y""\nz",\r\n\r\n1,2').map((r) => r.cells)).toEqual([
      ['a', 'b'],
      ['x, "y"\nz', ''],
      ['1', '2'],
    ]);
    expect(parseCsv('a,').map((r) => r.cells)).toEqual([['a', '']]);
    for (const broken of ['"a', '"a"b,c', 'a"b'])
      expect(() => parseCsv(broken), broken).toThrow('not valid CSV');
  });
  it('writes no formula and reads its own output back', () => {
    const values = ['=1+1', '+x', '-y', '@z', 'plain', 'a,"b"\nc', "'quoted"];
    const text = writeCsv([values]);
    expect(text).toContain("'=1+1");
    expect(parseCsv(text)[0]?.cells.map(readCell)).toEqual(values);
  });
});

describe('import, export and bulk operations', () => {
  let i: Inventory;
  let agreementId: string;
  beforeAll(async () => {
    i = await startInventory();
    agreementId = (await approved(i)).id;
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const COLUMNS = [
    'supplierAccountReference',
    'displayName',
    'agreementId',
    'providerId',
    'supplyType',
  ];
  const base = (extra: Record<string, string> = {}): Record<string, string> => ({
    supplierAccountReference: `ref-${randomUUID().slice(0, 8)}`,
    displayName: 'Imported',
    agreementId,
    providerId: 'provider-x',
    supplyType: 'SUBSCRIPTION_CAPACITY',
    ...extra,
  });
  const csv = (rows: Record<string, string>[]) => {
    const columns = [...new Set([...COLUMNS, ...rows.flatMap((row) => Object.keys(row))])];
    return writeCsv([columns, ...rows.map((row) => columns.map((column) => row[column] ?? ''))]);
  };
  const load = (text: string, dryRun = false) =>
    i.ok<SupplyImportResultDto>('POST', '/accounts/import', { csv: text, dryRun });
  const count = () => i.t.db.supplyAccount.count({ where: { agreementId } });

  it('checks without storing, imports, and repeats without a second record', async () => {
    const rows = [
      base({
        accountEmail: 'owner.private@example.test',
        maxConcurrency: '4',
        supportedModelIds: 'm-1|m-2',
        autoRenewal: 'TRUE',
        termStartsAt: i.at(-1000).slice(0, 10),
        termEndsAt: '2099-01-01',
        purchasedAt: i.at(-1000),
        currency: 'EUR',
        rateToUsd: '1.08',
        price: '20.00',
      }),
      base(),
    ];
    const [before, expenses] = [await count(), i.others.expenses.length];
    expect(await load(csv(rows), true)).toMatchObject({ dryRun: true, created: 2, failed: 0 });
    expect(await count()).toBe(before);
    const done = await load(csv(rows));
    expect(done).toMatchObject({ created: 2, unchanged: 0, failed: 0 });
    const account = await i.ok<SupplyAccountDto>('GET', `/accounts/${done.rows[0]?.id}`);
    expect(account).toMatchObject({
      state: 'PENDING_SETUP',
      routingEnabled: false,
      credentialId: null,
      maskedEmail: 'o***@example.test',
      maxConcurrency: 4,
      supportedModelIds: ['m-1', 'm-2'],
      autoRenewal: true,
    });
    expect(account.currentTerm?.endsAt).toBe('2099-01-01T00:00:00.000Z');
    // One call from the dry run (rolled back with it) and one from the import.
    expect(i.others.expenses.length).toBe(expenses + 2);
    const again = await load(csv(rows));
    expect(again).toMatchObject({ created: 0, unchanged: 2, failed: 0 });
    expect(again.rows.map((r) => [r.code, r.id])).toEqual(
      done.rows.map((r) => ['ALREADY_EXISTS', r.id]),
    );
    expect(await count()).toBe(before + 2);
    expect(i.others.expenses.length).toBe(expenses + 2);
  });

  it('refuses the whole file for a column that holds secrets, and names it', async () => {
    const before = await count();
    for (const column of [
      'password',
      'Portal Password',
      'PWD',
      'session_token',
      'Cookies',
      'api key',
      'clientSecret',
      'login',
      '2FA recovery-code',
      'رمز عبور',
    ]) {
      const refusal = await i.fails(400, 'POST', '/accounts/import', {
        csv: csv([base({ [column]: 'x' })]),
        dryRun: false,
      });
      expect(refusal, column).toMatchObject({ code: 'CSV_SECRET_COLUMN', details: { column } });
    }
    const unknown = { csv: csv([base({ colour: 'red' })]), dryRun: false };
    expect(await i.fails(400, 'POST', '/accounts/import', unknown)).toMatchObject({
      code: 'CSV_UNKNOWN_COLUMN',
      details: { column: 'colour' },
    });
    expect(await count()).toBe(before);
  });

  it('refuses a row whose content looks like a secret and never repeats the value', async () => {
    const values = [
      'password: hunter2secret',
      'رمز: hunter2secret',
      'someone@example.test:hunter2secret',
      'Cookie: auth=hunter2secret',
      'sessionid=hunter2secret',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJodW50ZXIyIn0.c2lnbmF0dXJl',
      'sk-hunter2secrethunter2secret',
      'Zk3jQ8vT1mN6xR4bW9cY2dF7gH5pL0sAhunter2secret',
    ];
    const bodies = values.flatMap((value) => [
      base({ notes: value }),
      base({ displayName: value }),
      base({ providerId: value }),
    ]);
    const res = await i.operator.request('POST', `${BASE}/accounts/import`, {
      csv: csv(bodies),
      dryRun: false,
    });
    const { rows } = res.json<{ data: SupplyImportResultDto }>().data;
    expect(rows.map((r) => [r.code, r.field])).toEqual(
      values.flatMap(() =>
        ['notes', 'displayName', 'providerId'].map((f) => ['SECRET_NOT_ALLOWED', f]),
      ),
    );
    expect(res.body).not.toMatch(/hunter2/i);
    expect(i.t.logs()).not.toMatch(/hunter2/i);
    // A file without a header row: the "column names" are data.
    const headless = await i.fails(400, 'POST', '/accounts/import', {
      csv: 'someone@example.test:hunter2secret,x\na,b',
      dryRun: true,
    });
    expect(headless).toMatchObject({ code: 'CSV_SECRET_COLUMN', details: { column: '#1' } });
  });

  it('reports every bad row by column and still imports the good ones', async () => {
    const term = {
      termStartsAt: '2026-01-01',
      termEndsAt: '2099-01-01',
      purchasedAt: '2026-01-01',
      currency: 'EUR',
      rateToUsd: '1',
      price: '5',
    };
    const twin = base();
    const cases: [Record<string, string>, string | null, string?][] = [
      [base(), null],
      [base({ agreementId: 'nope' }), 'UNKNOWN_REFERENCE', 'agreementId'],
      [base({ planId: 'nope' }), 'UNKNOWN_REFERENCE', 'planId'],
      [base({ dedicatedWorkspaceId: 'nope' }), 'UNKNOWN_REFERENCE', 'dedicatedWorkspaceId'],
      [base({ supplyType: 'DIRECT_METERED' }), 'VALIDATION_ERROR', 'supplyType'],
      [base({ renewalDate: '31/12/2026' }), 'VALIDATION_ERROR', 'renewalDate'],
      [base({ maxConcurrency: '1.5' }), 'VALIDATION_ERROR', 'maxConcurrency'],
      [base({ autoRenewal: 'maybe' }), 'VALIDATION_ERROR', 'autoRenewal'],
      [base({ displayName: '' }), 'VALIDATION_ERROR', 'displayName'],
      [base({ ...term, price: '5,00' }), 'VALIDATION_ERROR', 'price'],
      [base({ ...term, currency: 'euro' }), 'VALIDATION_ERROR', 'currency'],
      [base({ ...term, rateToUsd: '' }), 'VALIDATION_ERROR', 'rateToUsd'],
      [base({ price: '5' }), 'VALIDATION_ERROR'],
      [base({ ...term, termEndsAt: '2025-01-01' }), 'INVALID_PERIOD', 'termEndsAt'],
      [twin, null],
      [twin, 'DUPLICATE_ROW', 'supplierAccountReference'],
    ];
    const before = await count();
    for (const dryRun of [true, false]) {
      const result = await load(csv(cases.map(([row]) => row)), dryRun);
      for (const [index, [, code, field]] of cases.entries()) {
        expect(result.rows[index], `row ${index + 1}`).toMatchObject(
          code === null ? { ok: true } : { ok: false, code, ...(field ? { field } : {}) },
        );
      }
      expect(result).toMatchObject({ created: 2, failed: cases.length - 2 });
    }
    expect(await count()).toBe(before + 2);
  });

  it('exports metadata without a secret, a full address, notes or a formula', async () => {
    const { id } = await activeAccount(i, agreementId, {
      displayName: '=HYPERLINK("x")',
      accountEmail: 'export.private@example.test',
      notes: 'internal remark',
    });
    const res = await i.operator.request(
      'GET',
      `${BASE}/accounts/export?agreementId=${agreementId}`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    const [header, ...rows] = parseCsv(res.body);
    expect(header?.cells.join()).not.toMatch(/credential|secret|last4|notes/i);
    const mine = rows.find((row) => row.cells[0] === id);
    expect(mine?.cells).toContain('e***@example.test');
    expect(mine?.cells).toContain(`'=HYPERLINK("x")`);
    expect(res.body).not.toMatch(/export\.private|internal remark/);
    const secret = Object.values(await i.directory.credentialsOf(id))[0] as string;
    expect(res.body).not.toContain(secret.slice(-4));
    expect(rows).toHaveLength(await count());
  });

  it('runs bulk operations row by row', async () => {
    const good = [await activeAccount(i, agreementId), await activeAccount(i, agreementId)];
    const bare = await newAccount(i, agreementId);
    const ids = [good[0]?.id, bare.id, good[1]?.id, 'missing'] as string[];
    const bulk = async (action: string, extra: object = {}) => {
      const result = await i.ok<SupplyBulkResultDto>('POST', '/accounts/bulk', {
        action,
        accountIds: ids,
        ...extra,
      });
      expect(result.rows.map((row) => [row.row, row.id])).toEqual(ids.map((id, row) => [row, id]));
      expect(result.succeeded + result.failed).toBe(ids.length);
      return result.rows.map((row) => row.code ?? 'ok');
    };
    const pool = await i.ok<SupplyPoolDto>('POST', '/pools', { name: unique('Bulk') });
    expect(await bulk('enable_routing')).toEqual(['ok', 'CREDENTIAL_MISSING', 'ok', 'NOT_FOUND']);
    expect(await bulk('add_to_pool', { poolId: pool.id, weight: 5 })).toEqual([
      'ok',
      'ok',
      'ok',
      'NOT_FOUND',
    ]);
    const members = await i.ok<{ weight: number }[]>('GET', `/pools/${pool.id}/members`);
    expect(members.map((m) => m.weight)).toEqual([5, 5, 5]);
    expect(await bulk('remove_from_pool', { poolId: pool.id })).toEqual([
      'ok',
      'ok',
      'ok',
      'NOT_FOUND',
    ]);
    expect(await bulk('set_warning_days', { warningDays: [5, 9] })).toEqual([
      'ok',
      'ok',
      'ok',
      'NOT_FOUND',
    ]);
    expect((await i.ok<SupplyAccountDto>('GET', `/accounts/${bare.id}`)).warningDays).toEqual([
      9, 5,
    ]);
    expect(await bulk('disable_routing')).toEqual(['ok', 'ALREADY_DISABLED', 'ok', 'NOT_FOUND']);
    const maintenance = { to: 'MAINTENANCE', reason: 'planned work' };
    expect(await bulk('transition', maintenance)).toEqual([
      'ok',
      'TRANSITION_NOT_ALLOWED',
      'ok',
      'NOT_FOUND',
    ]);
    expect(await bulk('archive', { reason: 'cleaning up' })).toEqual([
      'ok',
      'ok',
      'ok',
      'NOT_FOUND',
    ]);
    expect(await bulk('archive', { reason: 'cleaning up' })).toEqual([
      'ACCOUNT_ARCHIVED',
      'ACCOUNT_ARCHIVED',
      'ACCOUNT_ARCHIVED',
      'NOT_FOUND',
    ]);
    await i.fails(400, 'POST', '/accounts/bulk', { action: 'delete', accountIds: ids });
    await i.fails(400, 'POST', '/accounts/bulk', {
      action: 'archive',
      reason: 'twice',
      accountIds: ['a', 'a'],
    });
  });
});
