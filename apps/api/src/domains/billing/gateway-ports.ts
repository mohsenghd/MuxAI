// The gateway depends on billing, so billing looks the gateway's ports up on use instead of
// injecting them. Without an implementation billing takes the safe path: expired holds wait for
// an operator, and publishing a price logs that it was not checked.
import type { ModuleRef } from '@nestjs/core';
import type { NanoUsd } from '@muxai/contracts';

/** Provided by billing for the gateway's idempotency keys: how an earlier request ended. */
export const REQUEST_CHARGE_PORT = Symbol.for('muxai.billing.RequestChargePort');

export interface RequestCharge {
  requestId: string;
  /**
   * OPEN: the hold stands, so the request runs or its outcome is not settled yet; there is no
   * charge to report. SETTLED: the hold is closed. RELEASED: nothing was charged.
   * UNDER_RECONCILIATION: the usage is unknown and an operator decides; `charged` is null.
   */
  state: 'OPEN' | 'SETTLED' | 'RELEASED' | 'UNDER_RECONCILIATION';
  /** Collected for the request, before any refund. */
  charged: NanoUsd | null;
}
export interface RequestChargePort {
  /** `null` = no request with this ID was authorized in this workspace. Reads only. */
  find(workspaceId: string, requestId: string): Promise<RequestCharge | null>;
}

export function optionalPort<T>(moduleRef: ModuleRef, token: symbol): T | null {
  try {
    return moduleRef.get<T>(token, { strict: false });
  } catch {
    return null;
  }
}
