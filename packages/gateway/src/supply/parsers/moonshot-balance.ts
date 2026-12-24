// Kimi Platform GET /v1/users/me/balance. The amounts are JSON numbers: their digits are taken from
// the answer's text, so no amount ever exists as a float.
// Source: https://platform.kimi.ai/docs/api/balance (read 2026-12-24). USD on platform.kimi.ai.
import type { SupplierBalanceReport, Supported } from '@muxai/contracts';

/** An exponent form is refused rather than rewritten. */
const AMOUNT = /^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/;
const MALFORMED = { supported: false, reason: 'malformed_response' } as const;

/** The source text of a JSON number; a string in the answer never passes for one. */
class Digits {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;
const keepDigits: Reviver = (_key, value, context) =>
  typeof value === 'number' ? new Digits(context?.source ?? '') : value;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const amount = (value: unknown): string | undefined =>
  value instanceof Digits && AMOUNT.test(value.text) ? value.text : undefined;
const optional = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : amount(value);

export function parseMoonshotUsersMeBalance(
  raw: string,
  reportedAt: string,
): Supported<SupplierBalanceReport> {
  let body: unknown;
  try {
    body = (JSON.parse as (text: string, reviver: Reviver) => unknown)(raw, keepDigits);
  } catch {
    return MALFORMED;
  }
  if (!isObject(body) || !isObject(body.data) || body.status === false) return MALFORMED;
  if (!(body.code instanceof Digits) || body.code.text !== '0') return MALFORMED;
  const total = amount(body.data.available_balance);
  const granted = optional(body.data.voucher_balance);
  const toppedUp = optional(body.data.cash_balance);
  if (total === undefined || granted === undefined || toppedUp === undefined) return MALFORMED;
  return {
    supported: true,
    value: {
      source: 'supplier',
      reportedAt,
      // Documented: at 0 or less, inference calls are refused.
      available: !total.startsWith('-') && /[1-9]/.test(total),
      balances: [{ currency: 'USD', total, granted, toppedUp }],
    },
  };
}
