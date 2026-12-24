// CSV import and export of inventory metadata. No secret enters or leaves through a file.
import { Injectable } from '@nestjs/common';
import {
  AppError,
  createSupplyAccountSchema,
  createSupplyTermSchema,
  MAX_IMPORT_ROWS,
  SUPPLY_IMPORT_COLUMNS,
  SUPPLY_IMPORT_REQUIRED,
  type CreateSupplyAccount,
  type CreateSupplyTerm,
  type Principal,
  type RowResult,
  type SupplyAccountDto,
  type SupplyAccountQuery,
  type SupplyImport,
  type SupplyImportResultDto,
} from '@muxai/contracts';
import type { ZodType } from 'zod';
import { AccountsService } from './accounts.service.ts';
import { ConnectionLookup, sellerOf } from './connection-facts.ts';
import { parseCsv, readCell, writeCsv } from './csv.ts';
import { normalizeReference, referenceScopes } from './reference.ts';
import { isSecretColumn, looksLikeSecretCell } from './secrets.ts';
import { InventoryWork, rowFailure } from './support.ts';
import { TermsService } from './terms.service.ts';

type Column = (typeof SUPPLY_IMPORT_COLUMNS)[number];
type Cells = Partial<Record<Column, string>>;

/** Import column -> field of createSupplyTermSchema. */
const TERM_COLUMNS = {
  termStartsAt: 'startsAt',
  termEndsAt: 'endsAt',
  purchasedAt: 'purchasedAt',
  currency: 'currency',
  rateToUsd: 'rateToUsd',
  price: 'price',
  procurementTax: 'procurementTax',
  initialVerification: 'initialVerification',
  repeatedVerification: 'repeatedVerification',
  otherCosts: 'otherCosts',
  termReference: 'reference',
} as const satisfies Partial<Record<Column, string>>;

class DryRunDone extends Error {}
class RowError extends Error {
  readonly code: string;
  readonly field: string;
  constructor(code: string, field: string) {
    super(code);
    this.code = code;
    this.field = field;
  }
}

@Injectable()
export class ImportService {
  constructor(
    private readonly work: InventoryWork,
    private readonly accounts: AccountsService,
    private readonly terms: TermsService,
    private readonly connections: ConnectionLookup,
  ) {}

  async run(principal: Principal, { csv, dryRun }: SupplyImport): Promise<SupplyImportResultDto> {
    const table = readTable(csv);
    const seen = new Set<string>();
    const agreements = await this.work.db.supplierAgreement.findMany({
      where: { id: { in: table.flatMap((cells) => cells.agreementId ?? []) } },
      select: { id: true, supplierId: true },
    });
    const suppliers = new Map(agreements.map(({ id, supplierId }) => [id, supplierId]));
    const connections = await this.connections.of(
      this.work.db,
      table.flatMap((cells) => cells.providerId ?? []),
    );
    const rows: RowResult[] = [];
    for (const [index, cells] of table.entries()) {
      const row = index + 1;
      try {
        const { account, term } = readRow(cells);
        const reference = normalizeReference(account.supplierAccountReference ?? '');
        // Without a reference a second import could not tell what is there already.
        if (reference === '') throw new RowError('VALIDATION_ERROR', 'supplierAccountReference');
        const keys = referenceScopes(
          suppliers.get(account.agreementId) ?? account.agreementId,
          sellerOf(connections.get(account.providerId)),
        ).map((scope) => JSON.stringify([scope, reference]));
        if (keys.some((key) => seen.has(key)))
          throw new RowError('DUPLICATE_ROW', 'supplierAccountReference');
        for (const key of keys) seen.add(key);
        rows.push({ row, ok: true, ...(await this.store(principal, account, term, dryRun)) });
      } catch (error) {
        rows.push({
          row,
          ok: false,
          ...(error instanceof RowError
            ? { code: error.code, field: error.field }
            : rowFailure(error)),
        });
      }
    }
    const unchanged = rows.filter((row) => row.code === 'ALREADY_EXISTS').length;
    const failed = rows.filter((row) => !row.ok).length;
    const result = {
      dryRun,
      created: rows.length - unchanged - failed,
      unchanged,
      failed,
    };
    if (!dryRun)
      // The rows are stored, each account with an audit entry of its own.
      await this.work.runAfter(principal, `the import ${JSON.stringify(result)}`, ({ note }) =>
        note('supply.accounts.imported', 'supply_account', 'import', result),
      );
    return { ...result, rows };
  }

  /** Every account that matches the filters. E-mail masked; no credential field, no notes. */
  async export(principal: Principal, query: SupplyAccountQuery): Promise<string> {
    const lines: (string | null)[][] = [EXPORT_COLUMNS.map(([header]) => header)];
    let cursor: string | null | undefined;
    do {
      const page = await this.accounts.list({ ...query, cursor: cursor ?? undefined, limit: 100 });
      for (const account of page.data)
        lines.push(EXPORT_COLUMNS.map(([, value]) => value(account)));
      cursor = page.nextCursor;
    } while (cursor);
    await this.work.run(principal, ({ note }) =>
      note('supply.accounts.exported', 'supply_account', 'export', { rows: lines.length - 1 }),
    );
    return writeCsv(lines);
  }

  /** The real code path. A dry run rolls it back, so it finds what the import would find. */
  private async store(
    principal: Principal,
    account: CreateSupplyAccount,
    term: CreateSupplyTerm | null,
    dryRun: boolean,
  ): Promise<{ id?: string; code?: string }> {
    const reference = normalizeReference(account.supplierAccountReference ?? '');
    const existing = (
      await this.work.db.supplyAccount.findMany({
        where: { agreementId: account.agreementId, supplierAccountReference: { not: null } },
        select: { id: true, supplierAccountReference: true },
      })
    ).find((row) => normalizeReference(row.supplierAccountReference ?? '') === reference);
    if (existing) return { id: existing.id, code: 'ALREADY_EXISTS' };
    await this.accounts.assertWorkspace(account);
    try {
      const id = await this.work.run(principal, async (work) => {
        const created = await this.accounts.createIn(work, principal, account);
        if (term)
          await this.terms.createIn(work, principal, created, term).catch((error: unknown) => {
            throw inTermColumn(error);
          });
        if (dryRun) throw new DryRunDone();
        return created;
      });
      return { id };
    } catch (error) {
      if (error instanceof DryRunDone) return {};
      throw error;
    }
  }
}

function readTable(csv: string): Cells[] {
  const [header, ...body] = parseCsv(csv);
  if (!header || body.length === 0) throw AppError.badRequest('CSV_EMPTY', 'The file has no rows.');
  if (body.length > MAX_IMPORT_ROWS)
    throw AppError.badRequest('CSV_TOO_MANY_ROWS', 'The file has too many rows.', {
      max: MAX_IMPORT_ROWS,
    });
  const columns = header.cells.map((cell, index): Column => {
    const name = cell.trim();
    const known = SUPPLY_IMPORT_COLUMNS.find((c) => c.toLowerCase() === name.toLowerCase());
    if (known) return known;
    // A file without a header row has data here: name the position instead of repeating a value.
    const column =
      name.length > 40 || looksLikeSecretCell(name) || name.includes('@') ? `#${index + 1}` : name;
    if (isSecretColumn(name) || looksLikeSecretCell(name))
      throw AppError.badRequest(
        'CSV_SECRET_COLUMN',
        'Passwords, cookies, tokens and keys cannot be imported. Remove this column and delete the file.',
        { column },
      );
    throw AppError.badRequest('CSV_UNKNOWN_COLUMN', 'The import does not know this column.', {
      column,
    });
  });
  const repeated = columns.find((column, index) => columns.indexOf(column) !== index);
  if (repeated)
    throw AppError.badRequest('CSV_DUPLICATE_COLUMN', 'A column appears twice.', {
      column: repeated,
    });
  const missing = SUPPLY_IMPORT_REQUIRED.find((column) => !columns.includes(column));
  if (missing)
    throw AppError.badRequest('CSV_MISSING_COLUMN', 'A required column is missing.', {
      column: missing,
    });
  return body.map(({ line, cells }) => {
    if (cells.length !== columns.length)
      throw AppError.badRequest('CSV_INVALID', 'A row has a different number of cells.', { line });
    return Object.fromEntries(
      cells
        .map((cell, index) => [columns[index], readCell(cell)])
        .filter(([, value]) => value !== ''),
    ) as Cells;
  });
}

function readRow(cells: Cells): { account: CreateSupplyAccount; term: CreateSupplyTerm | null } {
  for (const [column, value] of Object.entries(cells))
    if (looksLikeSecretCell(value)) throw new RowError('SECRET_NOT_ALLOWED', column);
  for (const column of SUPPLY_IMPORT_REQUIRED)
    if (cells[column] === undefined) throw new RowError('VALIDATION_ERROR', column);
  const list = (value: string | undefined) =>
    value
      ?.split('|')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  const account = parse(createSupplyAccountSchema, {
    supplierAccountReference: cells.supplierAccountReference,
    displayName: cells.displayName,
    agreementId: cells.agreementId,
    providerId: cells.providerId,
    supplyType: cells.supplyType,
    planId: cells.planId,
    accountEmail: cells.accountEmail,
    dedicatedWorkspaceId: cells.dedicatedWorkspaceId,
    quotaGroupId: cells.quotaGroupId,
    maxConcurrency: /^\d{1,9}$/.test(cells.maxConcurrency ?? '')
      ? Number(cells.maxConcurrency)
      : cells.maxConcurrency,
    supportedModelIds: list(cells.supportedModelIds),
    modalities: list(cells.modalities),
    autoRenewal:
      { true: true, false: false }[cells.autoRenewal?.toLowerCase() ?? ''] ?? cells.autoRenewal,
    renewalDate: cells.renewalDate,
    notes: cells.notes,
  });
  const given = Object.entries(TERM_COLUMNS).flatMap(([column, field]) => {
    const value = cells[column as Column];
    return value === undefined ? [] : [[field, /At$/.test(field) ? withTime(value) : value]];
  });
  if (given.length === 0) return { account, term: null };
  return { account, term: parse(createSupplyTermSchema, Object.fromEntries(given), termColumn) };
}

const withTime = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;

function parse<T>(schema: ZodType<T>, value: unknown, column = (field: string) => field): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new RowError('VALIDATION_ERROR', column(String(result.error.issues[0]?.path[0] ?? '')));
}

const termColumn = (field: string): string =>
  Object.entries(TERM_COLUMNS).find(([, target]) => target === field)?.[0] ?? field;

function inTermColumn(error: unknown): unknown {
  const field = error instanceof AppError ? error.details?.field : undefined;
  return error instanceof AppError && typeof field === 'string'
    ? new RowError(error.code, termColumn(field))
    : error;
}

const EXPORT_COLUMNS: [string, (account: SupplyAccountDto) => string | null][] = [
  ['id', (a) => a.id],
  ['supplierAccountReference', (a) => a.supplierAccountReference],
  ['displayName', (a) => a.displayName],
  ['supplierName', (a) => a.supplierName],
  ['agreementId', (a) => a.agreementId],
  ['agreementName', (a) => a.agreementName],
  ['agreementStatus', (a) => a.agreementStatus],
  ['providerId', (a) => a.providerId],
  ['supplyType', (a) => a.supplyType],
  ['planName', (a) => a.planName],
  ['maskedEmail', (a) => a.maskedEmail],
  ['state', (a) => a.state],
  ['routingEnabled', (a) => String(a.routingEnabled)],
  ['dedicatedWorkspaceId', (a) => a.dedicatedWorkspaceId],
  ['quotaGroupId', (a) => a.quotaGroupId],
  ['maxConcurrency', (a) => a.maxConcurrency?.toString() ?? null],
  ['supportedModelIds', (a) => a.supportedModelIds?.join('|') ?? null],
  ['modalities', (a) => a.modalities.join('|')],
  ['autoRenewal', (a) => String(a.autoRenewal)],
  ['renewalDate', (a) => a.renewalDate],
  ['termStartsAt', (a) => a.currentTerm?.startsAt ?? null],
  ['termEndsAt', (a) => a.currentTerm?.endsAt ?? null],
  ['createdAt', (a) => a.createdAt],
  ['archivedAt', (a) => a.archivedAt],
];
