// Money and date formatting. Money arrives as a USD string with nine fraction digits and is
// never converted to a JavaScript number: Intl formats the decimal string exactly, and derived
// amounts are computed with BigInt.
export type UiLocale = 'fa' | 'en';

const MONEY = /^-?\d+\.\d{9}$/;
const NANO = 1_000_000_000n;

export type MoneyPrecision = 'balance' | 'cost';

export function moneyToNano(value: string): bigint {
  if (!MONEY.test(value)) throw new Error(`Invalid money string: ${JSON.stringify(value)}`);
  return BigInt(value.replace('.', ''));
}

export function nanoToMoneyString(nano: bigint): string {
  const abs = nano < 0n ? -nano : nano;
  return `${nano < 0n ? '-' : ''}${abs / NANO}.${(abs % NANO).toString().padStart(9, '0')}`;
}

function numberLocale(locale: UiLocale): string {
  return locale === 'fa' ? 'fa-IR' : 'en-US';
}

/**
 * Balances show two digits and truncate (an available balance is never overstated).
 * Per-request costs show up to six; anything smaller is shown as "< 0.000001".
 */
export function formatUsd(
  value: string,
  locale: UiLocale,
  options: { precision?: MoneyPrecision; signed?: boolean } = {},
): string {
  const { precision = 'balance', signed = false } = options;
  const nano = moneyToNano(value);
  const abs = nano < 0n ? -nano : nano;
  const tiny = precision === 'cost' && abs > 0n && abs < 1000n;
  const shown = tiny ? (nano < 0n ? '-0.000001' : '0.000001') : value;

  const format: Intl.NumberFormatOptions & { roundingMode?: string } = {
    minimumFractionDigits: 2,
    maximumFractionDigits: precision === 'balance' ? 2 : 6,
    roundingMode: precision === 'balance' ? 'trunc' : 'halfExpand',
    signDisplay: signed ? 'exceptZero' : 'auto',
  };
  if (locale === 'en') {
    format.style = 'currency';
    format.currency = 'USD';
  }
  const text = new Intl.NumberFormat(numberLocale(locale), format).format(shown as Intl.StringNumericLiteral);
  const withUnit = locale === 'fa' ? `${text} دلار` : text;
  return tiny ? `< ${withUnit}` : withUnit;
}

/** Whole-number string (or bigint) with grouping separators. */
export function formatInteger(value: string | number | bigint, locale: UiLocale): string {
  const input = typeof value === 'string' ? BigInt(value) : value;
  return new Intl.NumberFormat(numberLocale(locale)).format(input);
}

export function formatToman(value: string | bigint, locale: UiLocale): string {
  return `${formatInteger(value, locale)} ${locale === 'fa' ? 'تومان' : 'TOMAN'}`;
}

/** TOMAN equivalent of a USD amount at the rate the API reported (truncated to whole TOMAN). */
export function usdToToman(value: string, tomanPerUsd: string): bigint {
  return (moneyToNano(value) * BigInt(tomanPerUsd)) / NANO;
}

/** Percentage from basis points without floating point, e.g. 900 -> "9", 925 -> "9.25". */
export function bpsToPercent(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const rest = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return rest ? `${whole}.${rest}` : String(whole);
}

function dateLocale(locale: UiLocale): string {
  return locale === 'fa' ? 'fa-IR-u-ca-persian' : 'en-US-u-ca-gregory';
}

export function formatDate(iso: string, locale: UiLocale): string {
  return new Intl.DateTimeFormat(dateLocale(locale), { dateStyle: 'medium' }).format(new Date(iso));
}

export function formatDateTime(iso: string, locale: UiLocale): string {
  return new Intl.DateTimeFormat(dateLocale(locale), { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );
}

/** A UTC calendar day ("2026-12-23") rendered in the locale's calendar. */
export function formatDay(day: string, locale: UiLocale): string {
  return new Intl.DateTimeFormat(dateLocale(locale), {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day.slice(0, 10)}T00:00:00Z`));
}

/** Converts Persian and Arabic-Indic digits to ASCII and removes grouping separators. */
export function normalizeDigits(input: string): string {
  return input
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\s,٬،_]/g, '')
    .replace(/٫/g, '.');
}
