// When a window starts and ends. Pure: the time is always an argument.
import type { SupplyQuotaDefinition } from '@muxai/database';

const DAY = 86_400_000;

export interface Bounds {
  startsAt: Date;
  /** `null`: rolling, or a supplier schedule whose next reset is not known. */
  endsAt: Date | null;
}

export type WindowRule = Pick<
  SupplyQuotaDefinition,
  | 'windowKind'
  | 'windowSeconds'
  | 'anchorAt'
  | 'renews'
  | 'calendarUnit'
  | 'timeZone'
  | 'anchorDay'
  | 'nextResetAt'
>;

/** The window that contains `now`. `previousEnd`: the end of the window before it, if any. */
export function boundsAt(rule: WindowRule, now: Date, previousEnd: Date | null): Bounds {
  switch (rule.windowKind) {
    case 'ROLLING':
      return { startsAt: now, endsAt: null };
    case 'FIXED': {
      const size = (rule.windowSeconds ?? 0) * 1_000;
      const anchor = rule.anchorAt?.getTime() ?? 0;
      // A bundle is one window for ever, before its start and after its end too.
      if (!rule.renews) return { startsAt: new Date(anchor), endsAt: new Date(anchor + size) };
      const start = anchor + Math.floor((now.getTime() - anchor) / size) * size;
      return { startsAt: new Date(start), endsAt: new Date(start + size) };
    }
    case 'CALENDAR':
      return calendarBounds(rule, now);
    case 'SUPPLIER_SCHEDULE': {
      const { nextResetAt } = rule;
      return {
        startsAt: previousEnd ?? now,
        endsAt: nextResetAt && nextResetAt > now ? nextResetAt : null,
      };
    }
  }
}

function calendarBounds(rule: WindowRule, now: Date): Bounds {
  const zone = rule.timeZone ?? 'UTC';
  const { year, month, day } = localDate(now, zone);
  if (rule.calendarUnit === 'MONTH') {
    const anchor = rule.anchorDay ?? 1;
    // Day 31 means the last day of a shorter month.
    const boundary = (m: number): Date => {
      const lastDay = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
      return startOfDay(Date.UTC(year, m, Math.min(anchor, lastDay)), zone);
    };
    const thisMonth = boundary(month);
    return thisMonth <= now
      ? { startsAt: thisMonth, endsAt: boundary(month + 1) }
      : { startsAt: boundary(month - 1), endsAt: thisMonth };
  }
  const today = Date.UTC(year, month, day);
  if (rule.calendarUnit === 'WEEK') {
    const isoWeekday = new Date(today).getUTCDay() || 7;
    const start = today - ((isoWeekday - (rule.anchorDay ?? 1) + 7) % 7) * DAY;
    return { startsAt: startOfDay(start, zone), endsAt: startOfDay(start + 7 * DAY, zone) };
  }
  return { startsAt: startOfDay(today, zone), endsAt: startOfDay(today + DAY, zone) };
}

/**
 * The first instant of a local day. `day` is that date as UTC midnight. Where the clock change
 * skips midnight, the day starts at the change; where midnight happens twice, at the first one.
 */
function startOfDay(day: number, zone: string): Date {
  const candidates = [day - DAY, day + DAY]
    .map((nearby) => day - zoneOffset(nearby, zone))
    .filter((instant) => {
      const local = localDate(new Date(instant), zone);
      return Date.UTC(local.year, local.month, local.day) === day;
    });
  if (candidates.length === 0) throw new Error(`no start of day in ${zone}`);
  return new Date(Math.min(...candidates));
}

/** Local time minus UTC, in milliseconds. */
function zoneOffset(instant: number, zone: string): number {
  const { year, month, day, hour, minute, second } = localDate(new Date(instant), zone);
  return Date.UTC(year, month, day, hour, minute, second) - Math.floor(instant / 1_000) * 1_000;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function localDate(at: Date, zone: string) {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return {
    year: parts.year ?? 0,
    month: (parts.month ?? 1) - 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A bucket counts until all of it has left the window: late by up to one bucket, never early. */
export function bucketFreeAt(
  bucketStart: Date,
  bucketSeconds: number,
  windowSeconds: number,
): Date {
  return new Date(bucketStart.getTime() + (bucketSeconds + windowSeconds) * 1_000);
}

export function bucketAt(now: Date, bucketSeconds: number): Date {
  const size = bucketSeconds * 1_000;
  return new Date(Math.floor(now.getTime() / size) * size);
}
