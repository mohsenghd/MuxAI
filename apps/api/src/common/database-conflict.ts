// A transaction that the database ended in favour of another one: 409, not a fault of the server.
// It was rolled back as a whole, but the request may have committed another one before, so the
// answer does not promise that nothing was changed.
import { AppError } from '@muxai/contracts';
import { Prisma } from '@muxai/database';

/** serialization_failure, deadlock_detected */
const SQL_STATES = ['40001', '40P01'];

export function asDatabaseConflict(error: unknown): AppError | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return null;
  // Raw statements keep the database's own code, the others are translated.
  const { driverAdapterError } = (error.meta ?? {}) as {
    driverAdapterError?: { cause?: { originalCode?: string } };
  };
  const state = driverAdapterError?.cause?.originalCode;
  if (error.code !== 'P2034' && !(state !== undefined && SQL_STATES.includes(state))) return null;
  return AppError.conflict(
    'CONCURRENT_CHANGE',
    'Another change happened at the same moment. Please try again.',
  );
}
