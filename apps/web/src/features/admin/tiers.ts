import { formatNanoUsd, usdDecimalToNano } from '@muxai/contracts';
import { bpsToPercent, normalizeDigits } from '@muxai/ui';

export interface Tier {
  minMonthlySpend: string;
  discountBps: number;
}

/** "100 5" means from 100 USD of monthly spend, 5 percent off. */
export const tiersToText = (tiers: Tier[]): string =>
  tiers
    .map((t) => `${t.minMonthlySpend.replace(/\.?0+$/, '')} ${bpsToPercent(t.discountBps)}`)
    .join('\n');

/** One tier per line. An unreadable line becomes an invalid tier so the schema rejects the form. */
export function parseTiers(input: string): Tier[] {
  return input
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      // Digits are normalized per part: normalizing the whole line would drop the separator.
      const [spend = '', percent = '', ...rest] = line.replace(/\s*[%٪]$/, '').split(/\s+/).map(normalizeDigits);
      const discount = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(percent);
      if (rest.length > 0 || !discount || !/^\d+(\.\d{1,9})?$/.test(spend)) {
        return { minMonthlySpend: line, discountBps: Number.NaN };
      }
      return {
        minMonthlySpend: formatNanoUsd(usdDecimalToNano(spend)),
        discountBps: Number(discount[1]) * 100 + Number((discount[2] ?? '').padEnd(2, '0')),
      };
    });
}
