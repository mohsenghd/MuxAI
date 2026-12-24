import { AppError } from '@muxai/contracts';
import { Prisma } from '@muxai/database';

export type Tx = Prisma.TransactionClient;

export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Turns a unique violation of the action into a 409 with this code. */
export async function uniqueOr<T>(
  code: string,
  message: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (isUniqueViolation(error)) throw AppError.conflict(code, message);
    throw error;
  }
}

/** Drops keys that were not sent, so an update touches only what the operator changed. */
export function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

/** A connection under a supplier agreement is not an ordinary metered provider (D-P3-1). */
export const managedUnderSupply = (): AppError =>
  AppError.conflict(
    'MANAGED_UNDER_SUPPLY',
    'This connection belongs to a supplier agreement. Change it under Supply.',
  );
