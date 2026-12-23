// Every code the contracts publish for supply screens has a label in both languages.
import {
  INVENTORY_REFUSAL_CODES,
  ROUTE_REFUSAL_CLAUSES,
  ROUTE_REFUSAL_REASONS,
  ROUTING_REFUSAL_CODES,
  SUPPLY_IDENTITY_ERROR_CODES,
  SUPPLY_RECONCILIATION_CHECKS,
} from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import adminEn from '../messages/en/admin.json';
import errorsEn from '../messages/en/errors.json';
import supplyEn from '../messages/en/supply.json';
import adminFa from '../messages/fa/admin.json';
import errorsFa from '../messages/fa/errors.json';
import supplyFa from '../messages/fa/supply.json';

describe.each([
  ['en', supplyEn, adminEn, errorsEn],
  ['fa', supplyFa, adminFa, errorsFa],
])('published codes have %s labels', (_locale, supply, admin, errors) => {
  it.each([
    ['routing refusals', ROUTING_REFUSAL_CODES, supply.reasons],
    ['source refusals', ROUTE_REFUSAL_REASONS, supply.refusals],
    ['agreement clauses', ROUTE_REFUSAL_CLAUSES, supply.clauses],
    ['expense checks', SUPPLY_RECONCILIATION_CHECKS, admin.supplyReconciliation.checks],
    ['inventory refusals', INVENTORY_REFUSAL_CODES, supply.reasons],
    ['supply identity errors', SUPPLY_IDENTITY_ERROR_CODES, errors],
  ])('%s', (_name, codes, labels) => {
    expect(codes.filter((code) => !(code in labels))).toEqual([]);
  });
});
