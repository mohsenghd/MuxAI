// The part of the SYNTHETIC supplier's control plane that the demo seed needs: is it there, and
// register these accounts. The supplier is a local test fixture (tests/fixtures/synthetic-supplier);
// it is written out here because the API build does not include the tests folder.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const TIMEOUT_MS = 3_000;

export interface SyntheticWindow {
  key: string;
  unit: 'REQUESTS' | 'TOKENS_TOTAL';
  allowance: number;
  kind: 'FIXED' | 'ROLLING';
  sizeSeconds: number;
}

export interface SyntheticAccountSpec {
  id: string;
  secret: string;
  plan: string;
  groupId?: string;
  windows: SyntheticWindow[];
  concurrency: number;
}

export interface SyntheticGroupSpec {
  id: string;
  windows: SyntheticWindow[];
}

export function syntheticControlClient(url: string, token: string) {
  const base = url.replace(/\/+$/, '');

  async function call(path: string, body?: unknown): Promise<unknown> {
    // Neither the token nor an account secret may leave this machine.
    if (!LOOPBACK.has(new URL(base).hostname)) {
      throw new Error('the synthetic supplier must be on this machine');
    }
    const response = await fetch(`${base}/__control/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(`synthetic supplier control ${path}: HTTP ${response.status}`);
    return response.json();
  }

  return {
    /** `null` when it answers as the synthetic supplier, else why it cannot be used. */
    async unavailable(): Promise<string | null> {
      try {
        const state = (await call('state')) as { synthetic?: unknown };
        return state.synthetic === true ? null : 'what answers there is not the synthetic supplier';
      } catch (error) {
        return error instanceof Error ? error.message : 'not reachable';
      }
    },
    /** Its state is in memory: called on every seed run. Registering again keeps consumption. */
    async register(groups: SyntheticGroupSpec[], accounts: SyntheticAccountSpec[]): Promise<void> {
      await call('accounts', { groups, accounts });
    },
  };
}
