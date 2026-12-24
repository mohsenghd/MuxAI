// The one place that knows how the profile registry is asked. The command sees what live mode
// sees, so a SYNTHETIC profile is not even in its list; `gate.ts` refuses one all the same.
import type { SupplierProfile } from '../../packages/contracts/src/supply-profiles.ts';
import { supplierProfiles } from '../../packages/gateway/src/supply/profiles/index.ts';

export const liveProfiles = (): readonly SupplierProfile[] => supplierProfiles('live');
