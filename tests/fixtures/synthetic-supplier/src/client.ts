// Small client of the control plane for test suites and the demo seed.
import { DEFAULT_CONTROL_TOKEN } from './types.ts';
import type {
  AccountsRequest,
  ClockRequest,
  CreatedAccount,
  FaultSpec,
  SupplierStateWire,
} from './types.ts';

export function syntheticControl(url: string, controlToken: string = DEFAULT_CONTROL_TOKEN) {
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${url.replace(/\/+$/, '')}/__control/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`synthetic control ${path}: HTTP ${response.status} ${text}`);
    }
    return JSON.parse(text) as T;
  }
  return {
    reset: () => call<{ ok: true }>('reset', {}),
    accounts: async (request: AccountsRequest): Promise<CreatedAccount[]> =>
      (await call<{ accounts: CreatedAccount[] }>('accounts', request)).accounts,
    clock: (request: ClockRequest) => call<{ now: string }>('clock', request),
    faults: (fault: FaultSpec) => call<{ ok: true }>('faults', fault),
    expire: (accountId: string) => call<{ expiresAt: string }>('expire', { accountId }),
    state: () => call<SupplierStateWire>('state'),
  };
}
