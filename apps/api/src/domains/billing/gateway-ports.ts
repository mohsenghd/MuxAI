// The gateway depends on billing, so billing looks the gateway's ports up on use instead of
// injecting them. Without an implementation billing takes the safe path: expired holds wait for
// an operator, and publishing a price logs that it was not checked.
import type { ModuleRef } from '@nestjs/core';

export function optionalPort<T>(moduleRef: ModuleRef, token: symbol): T | null {
  try {
    return moduleRef.get<T>(token, { strict: false });
  } catch {
    return null;
  }
}
