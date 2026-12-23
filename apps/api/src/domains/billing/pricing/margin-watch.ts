import type { ModuleRef } from '@nestjs/core';
import { optionalPort } from '../gateway-ports.ts';
import { MARGIN_WATCH_PORT, type MarginWatchPort } from '../supply-ports.ts';

/** The change itself when supply economics is not there to compare margins. */
export function watchingMargins<T>(
  moduleRef: ModuleRef,
  change: () => Promise<T>,
  scope?: Parameters<MarginWatchPort['announceAfter']>[1],
): Promise<T> {
  const watch = optionalPort<MarginWatchPort>(moduleRef, MARGIN_WATCH_PORT);
  return watch ? watch.announceAfter(change, scope) : change();
}
