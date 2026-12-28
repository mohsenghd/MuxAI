export function latinNumber(text: string) {
  return text
    .trim()
    .replace(/[۰-۹٠-٩]/g, (char) => String(char.charCodeAt(0) & 15))
    .replaceAll('٫', '.');
}

export type EstimateInput = Record<
  'requests' | 'input' | 'output' | 'inputPrice' | 'outputPrice',
  string
>;

// Exact arithmetic for a public what-if calculation. No quote, booking or exchange-rate lookup.
export function monthlyEstimate(form: EstimateInput): bigint | null {
  const { requests, input, output, inputPrice, outputPrice } = form;
  const counts = [requests, input, output].map(latinNumber);
  const rates = [inputPrice, outputPrice].map(latinNumber);
  if (
    !counts.every((v) => /^\d{1,9}$/.test(v)) ||
    !rates.every((v) => /^\d{1,6}(?:\.\d{1,6})?$/.test(v))
  )
    return null;
  const micro = (index: number) => {
    const [usd = '0', fraction = ''] = rates[index]!.split('.');
    return BigInt(usd + fraction.padEnd(6, '0'));
  };
  const total =
    BigInt(counts[0]!) * (BigInt(counts[1]!) * micro(0) + BigInt(counts[2]!) * micro(1));
  // Rates are in micro-USD per million tokens. Round only the combined monthly total to cents.
  return (total + 5_000_000_000n) / 10_000_000_000n;
}

export function formatEstimate(cents: bigint, locale: string): string {
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
  const fraction = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2 }).format(cents % 100n);
  return usd
    .formatToParts(cents / 100n)
    .map((p) => (p.type === 'fraction' ? fraction : p.value))
    .join('');
}
