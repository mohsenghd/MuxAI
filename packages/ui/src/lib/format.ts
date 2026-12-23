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
 * Intl starts a signed Persian number with a left-to-right mark. `<bdi>` and `dir="auto"` take the
 * direction of the first strong character, so that mark turned the whole amount left to right and
 * put the Persian unit on the wrong side. The mark is replaced by a left-to-right isolate, which
 * keeps sign and digits together and leaves the direction to the unit. (HTML does look inside
 * isolates, so the mark itself has to go.) Unsigned and English output is returned as it is.
 */
function isolateSigned(number: string): string {
  return number.startsWith('\u200e') ? `\u2066${number.slice(1)}\u2069` : number;
}

/**
 * Balances show two digits and truncate (an available balance is never overstated); under one
 * cent they keep six, so that credit which is left never reads as zero.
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
  const underCent = precision === 'balance' && abs > 0n && abs < 10_000_000n;
  const shown = tiny ? (nano < 0n ? '-0.000001' : '0.000001') : value;

  const format: Intl.NumberFormatOptions & { roundingMode?: string } = {
    minimumFractionDigits: 2,
    maximumFractionDigits: precision === 'balance' && !underCent ? 2 : 6,
    roundingMode: precision === 'balance' ? 'trunc' : 'halfExpand',
    signDisplay: signed ? 'exceptZero' : 'auto',
  };
  if (locale === 'en') {
    format.style = 'currency';
    format.currency = 'USD';
  }
  const text = new Intl.NumberFormat(numberLocale(locale), format).format(shown as Intl.StringNumericLiteral);
  const withUnit = locale === 'fa' ? `${isolateSigned(text)} دلار` : text;
  // The "<" sign is mirrored and misplaced inside right-to-left text, so Persian says it in words.
  return tiny ? `${locale === 'fa' ? 'کمتر از' : '<'} ${withUnit}` : withUnit;
}

/** Whole-number string (or bigint) with grouping separators. */
export function formatInteger(value: string | number | bigint, locale: UiLocale): string {
  const input = typeof value === 'string' ? BigInt(value) : value;
  return new Intl.NumberFormat(numberLocale(locale)).format(input);
}

export function formatToman(value: string | bigint, locale: UiLocale): string {
  return `${isolateSigned(formatInteger(value, locale))} ${locale === 'fa' ? 'تومان' : 'TOMAN'}`;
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

/**
 * A percentage from basis points in the digits and sign placement of the locale. Intl reads the
 * decimal string exactly, so nothing passes through floating point.
 */
export function formatPercent(bps: number, locale: UiLocale): string {
  return new Intl.NumberFormat(numberLocale(locale), { style: 'percent', maximumFractionDigits: 2 }).format(
    `${Math.trunc(bps)}e-4` as Intl.StringNumericLiteral,
  );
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

/** A UTC calendar day with its year, e.g. to confirm what a date input selected. */
export function formatCalendarDate(day: string, locale: UiLocale): string {
  return new Intl.DateTimeFormat(dateLocale(locale), { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${day.slice(0, 10)}T00:00:00Z`),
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

/** Items of a list shown in running text, with the separator of the language. */
export function formatList(items: readonly string[], locale: UiLocale): string {
  return items.join(locale === 'fa' ? '، ' : ', ');
}
