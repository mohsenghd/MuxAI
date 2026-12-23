// Per-request context for log lines and audit entries. Never use it for authorization:
// the Principal is the only trusted source of identity.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
  ip: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** Undefined outside a request (jobs, startup). */
export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
