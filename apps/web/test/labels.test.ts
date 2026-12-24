// Every code the contracts publish for supply screens has a label in both languages.
import {
  accountDrainSchema,
  CONNECTION_CHECK_STATUSES,
  marginRefusalSchema,
  supplierBalanceReadDtoSchema,
  INVENTORY_REFUSAL_CODES,
  ROUTE_REFUSAL_CLAUSES,
  ROUTE_REFUSAL_REASONS,
  ROUTING_REFUSAL_CODES,
  SUPPLY_IDENTITY_ERROR_CODES,
  SUPPLY_RECONCILIATION_CHECKS,
} from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import analyticsEn from '../messages/en/supply-analytics.json';
import connectionsEn from '../messages/en/supply-connections.json';
import analyticsFa from '../messages/fa/supply-analytics.json';
import connectionsFa from '../messages/fa/supply-connections.json';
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

// The enums of the distribution, drain and balance DTOs, read from the schemas themselves: a value
// added to one of them without a text fails here.
describe.each([
  ['en', supplyEn, adminEn, connectionsEn, analyticsEn],
  ['fa', supplyFa, adminFa, connectionsFa, analyticsFa],
])('enums of the distribution screens have %s labels', (_locale, supply, admin, connections, analytics) => {
  it.each([
    ['margin bases', marginRefusalSchema.shape.basis.options, connections.distribution.basis],
    ['margin units', marginRefusalSchema.shape.unit.options, analytics.prices],
    ['stop causes', accountDrainSchema.shape.stoppedBy.element.options, connections.distribution.stoppedBy],
    ['unread balance reasons', supplierBalanceReadDtoSchema.shape.reason.unwrap().options, admin.supplierBalance.reason],
    // Also the reasons of `excluded` and `ranOut` in a preview, `account_reserve` among them.
    ['route refusals', ROUTE_REFUSAL_REASONS, supply.refusals],
    ['check statuses', CONNECTION_CHECK_STATUSES, connections.check],
  ])('%s', (_name, codes, labels) => {
    expect(codes.length).toBeGreaterThan(0);
    expect(codes.filter((code) => !(code in labels))).toEqual([]);
  });

  it('names the figures of the preview', () => {
    expect(connections.distribution.ranOut).toContain('{after}');
    expect(connections.distribution.beyondBundle).toBeTruthy();
  });
});
