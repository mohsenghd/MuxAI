import { AppError } from '@muxai/contracts';

export const DAY_MS = 86_400_000;
const MAX_DAYS = 366;

export interface ReportRange {
  from: Date;
  /** Exclusive. */
  to: Date;
}

/** The range asked for; by default the 30 days up to and including now. */
export function reportRange(
  query: { from?: Date | undefined; to?: Date | undefined },
  now: Date,
): ReportRange {
  const to = query.to ?? new Date(now.getTime() + 1);
  const from = query.from ?? new Date(to.getTime() - 30 * DAY_MS);
  if (from >= to || to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
    throw AppError.badRequest(
      'VALIDATION_ERROR',
      `The range must be 1 to ${String(MAX_DAYS)} days`,
    );
  }
  return { from, to };
}

/** Query strings to dates. */
export const datesOf = (query: { from?: string | undefined; to?: string | undefined }) => ({
  from: query.from ? new Date(query.from) : undefined,
  to: query.to ? new Date(query.to) : undefined,
});

/** Prisma filter on `createdAt`. */
export function createdWithin(query: { from?: string | undefined; to?: string | undefined }) {
  const { from, to } = datesOf(query);
  if (!from && !to) return {};
  return { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } };
}
