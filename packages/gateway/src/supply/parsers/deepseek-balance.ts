// DeepSeek GET /user/balance. Pure: the text of the answer in, a report or "malformed" out.
// Source: https://api-docs.deepseek.com/api/get-user-balance/ (read 2026-12-24). A balance is not a quota.
import type { SupplierBalanceLine, SupplierBalanceReport, Supported } from '@muxai/contracts';

const AMOUNT = /^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/;
const MALFORMED = { supported: false, reason: 'malformed_response' } as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isAmount = (value: unknown): value is string =>
  typeof value === 'string' && AMOUNT.test(value);
/** Absent is unknown (null); present and unreadable spoils the whole answer. */
const optional = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : isAmount(value) ? value : undefined;

export function parseDeepSeekUserBalance(
  raw: string,
  reportedAt: string,
): Supported<SupplierBalanceReport> {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return MALFORMED;
  }
  if (!isObject(body) || !Array.isArray(body.balance_infos) || body.balance_infos.length === 0) {
    return MALFORMED;
  }
  const available = body.is_available ?? null;
  if (available !== null && typeof available !== 'boolean') return MALFORMED;
  const balances: SupplierBalanceLine[] = [];
  for (const line of body.balance_infos as unknown[]) {
    if (!isObject(line)) return MALFORMED;
    const { currency, total_balance: total } = line;
    const granted = optional(line.granted_balance);
    const toppedUp = optional(line.topped_up_balance);
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return MALFORMED;
    if (!isAmount(total) || granted === undefined || toppedUp === undefined) return MALFORMED;
    // Two lines of one currency would leave the balance ambiguous.
    if (balances.some((known) => known.currency === currency)) return MALFORMED;
    balances.push({ currency, total, granted, toppedUp });
  }
  return { supported: true, value: { source: 'supplier', reportedAt, available, balances } };
}
