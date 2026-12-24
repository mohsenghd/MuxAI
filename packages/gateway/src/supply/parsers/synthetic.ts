// Answers of the local synthetic supplier (tests/fixtures/synthetic-supplier): both of its modes
// share the account, the usage report and the quota headers.
import { QUOTA_UNITS } from '@muxai/contracts';
import type {
  QuotaSignal,
  QuotaUnit,
  SupplierQuotaReport,
  SupplierQuotaWindowReport,
} from '@muxai/contracts';
import { count, isRecord, malformed } from '../../adapters/http.ts';
import { carriesSecret } from '../../secrets.ts';

export type SyntheticAccountState = 'active' | 'expired' | 'restricted';

export function parseSyntheticAccount(body: unknown): SyntheticAccountState {
  const state = isRecord(body) ? body.state : null;
  if (state === 'active' || state === 'expired' || state === 'restricted') return state;
  throw malformed('account without a known state');
}

/** Throws when a part cannot be read: a failed report, not a missing capability. */
export function parseSyntheticQuota(
  body: unknown,
  secrets: readonly string[],
): SupplierQuotaReport {
  const reportedAt = isRecord(body) ? isoOrNull(body.reportedAt) : null;
  if (!isRecord(body) || !Array.isArray(body.windows) || reportedAt === null)
    throw malformed('usage report without windows');
  return {
    source: 'supplier',
    reportedAt,
    windows: (body.windows as unknown[]).map((raw) => windowOf(raw, secrets)),
  };
}

export function syntheticQuotaSignal(headers: Headers): QuotaSignal | null {
  const scope = headers.get('x-quota-scope');
  if (scope !== 'account' && scope !== 'group') return null;
  const key = decoded(headers.get('x-quota-key'));
  return {
    scope,
    resetsAt: isoOrNull(headers.get('x-quota-reset')),
    ...(key ? { key } : {}),
  };
}

function decoded(value: string | null): string | null {
  try {
    return value === null ? null : decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** A report that cannot be read exactly is refused as a whole: half a quota would mislead. */
function windowOf(raw: unknown, secrets: readonly string[]): SupplierQuotaWindowReport {
  if (!isRecord(raw) || typeof raw.key !== 'string' || !isUnit(raw.unit))
    throw malformed('usage window without key or unit');
  const model = typeof raw.model === 'string' ? raw.model : null;
  if (carriesSecret(raw.key, secrets) || (model !== null && carriesSecret(model, secrets)))
    throw malformed('usage window named like a credential');
  const consumed = amountOf(raw.consumed);
  const allowance = raw.allowance === null ? null : amountOf(raw.allowance);
  if (consumed === null || (allowance === null && raw.allowance !== null))
    throw malformed('usage window without amounts');
  return {
    key: raw.key,
    unit: raw.unit,
    allowance,
    consumed,
    resetsAt: isoOrNull(raw.resetsAt),
    shared: raw.shared === true,
    ...(model === null ? {} : { model }),
  };
}

const isUnit = (value: unknown): value is QuotaUnit =>
  (QUOTA_UNITS as readonly unknown[]).includes(value);

function amountOf(value: unknown): bigint | null {
  if (typeof value === 'string' && /^\d{1,30}$/.test(value)) return BigInt(value);
  const whole = count(value);
  return whole === null ? null : BigInt(whole);
}
