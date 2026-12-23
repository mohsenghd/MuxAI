// Fails every write of a request in turn, and says what was committed all the same.
import type { Request } from '../../billing/write-routes.ts';
import type { SessionClient } from '../../identity/helpers.ts';
import type { WriteFaults } from './faults.ts';

export type Answer = { statusCode: number; body: string };
export type Call = () => Promise<Answer>;
export const codeOf = ({ body }: Answer): string | null => {
  try {
    return (JSON.parse(body) as { error?: { code: string } }).error?.code ?? null;
  } catch {
    return null;
  }
};
/** What a sweep found that must not be; the table names the write that failed. */
export interface Swept {
  wrong: string[];
  /** Writes whose failure the caller is not told about: the change itself is stored. */
  after: string[];
  writes: number;
}

/** Fails the first write, then the second one, and so on, until the request gets through. */
export async function sweepOne(faults: WriteFaults, name: string, call: Call): Promise<Swept> {
  const found: Swept = { wrong: [], after: [], writes: 0 };
  for (let nth = 1; nth < 200; nth += 1) {
    const { result, failedAt, committed } = await faults.during(nth, call);
    const what = `${name}, write ${nth} (${failedAt}): ${result.statusCode} ${codeOf(result)}`;
    if (result.statusCode < 300) {
      if (failedAt) found.after.push(what);
      return found;
    }
    if (!failedAt) {
      found.wrong.push(`${name}, the repeat after ${nth - 1} conflicts: ${what} ${result.body}`);
      return found;
    }
    found.writes = nth;
    if (result.statusCode !== 409 || codeOf(result) !== 'CONCURRENT_CHANGE') found.wrong.push(what);
    if (committed.length > 0)
      found.wrong.push(`${what}, but committed ${[...new Set(committed)].join()}`);
  }
  throw new Error(`${name} never gets through`);
}

export async function sweepRequests(
  faults: WriteFaults,
  session: SessionClient,
  requests: Request[],
) {
  const all: Swept = { wrong: [], after: [], writes: 0 };
  for (const [method, path, body] of requests) {
    const name = `${method} ${path.replaceAll(/\/[a-z0-9_-]{20,}/gi, '/:id')}`;
    const { wrong, after, writes } = await sweepOne(faults, name, () =>
      session.request(method, path, body),
    );
    all.wrong.push(...wrong);
    all.after.push(...after);
    all.writes += writes;
  }
  if (all.after.length > 0) console.warn(all.after.join('\n'));
  return all;
}
