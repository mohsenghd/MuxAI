// Time ranges of the analytics screens. `from` is inclusive; an omitted `to` means "now" (the
// server's default), so a relative range never asks for a moment in the future.
export const RANGES = ['5m', '1h', 'today', '7d', 'month', 'custom'] as const;
export type RangeKey = (typeof RANGES)[number];

export interface Interval {
  from: string;
  to?: string;
}

/** `null` = the custom dates are incomplete, reversed or in the future. */
export function intervalOf(range: RangeKey, now: Date, custom: { from: string; to: string } = { from: '', to: '' }): Interval | null {
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  switch (range) {
    case '5m':
      return { from: minutesAgo(5) };
    case '1h':
      return { from: minutesAgo(60) };
    case 'today':
      // The viewer's own day.
      return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString() };
    case '7d':
      return { from: minutesAgo(7 * 24 * 60) };
    case 'month':
      // The UTC month, which is the accounting month of the server.
      return { from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString() };
    case 'custom': {
      const from = Date.parse(custom.from);
      const to = Date.parse(custom.to);
      if (Number.isNaN(from) || Number.isNaN(to) || from >= to || to > now.getTime()) return null;
      return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    }
  }
}
