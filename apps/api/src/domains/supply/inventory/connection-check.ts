// How a connection check is read. Only VERIFIED is a pass, whatever `ok` says: a seller without a
// free call leaves the account unverified.
import {
  CONNECTION_CHECK_STATUSES,
  type ConnectionCheckResult,
  type ConnectionCheckStatus,
} from '@muxai/contracts';

const known = (value: unknown): ConnectionCheckStatus | undefined =>
  CONNECTION_CHECK_STATUSES.find((status) => status === value);

export const isPass = ({ status }: Pick<ConnectionCheckResult, 'status'>): boolean =>
  status === 'VERIFIED';

/** Of a stored check; one from before the statuses were stored only says whether it passed. */
export const checkStatus = (stored: string | null, ok: boolean | null): ConnectionCheckStatus =>
  known(stored) ?? (ok ? 'VERIFIED' : 'UNKNOWN_UPSTREAM_RESULT');
