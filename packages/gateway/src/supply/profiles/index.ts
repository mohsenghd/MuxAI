// The allowlist of supplier profiles. Owner: NOVA (registry owner). Scaffold by ASTRA.
// A profile exists only as a file in this directory, reviewed like any other code.
import type { SupplierProfile } from '@muxai/contracts';
import { CONTRACTED_FIXTURE_PROFILES } from './contracted-fixture.ts';
import { DEEPSEEK_PROFILES } from './deepseek.ts';
import { GLM_PROFILES } from './glm.ts';
import { KIMI_PROFILES } from './kimi.ts';
import { QWEN_PROFILES } from './qwen.ts';

export const SUPPLIER_PROFILES: readonly SupplierProfile[] = [
  ...GLM_PROFILES,
  ...DEEPSEEK_PROFILES,
  ...QWEN_PROFILES,
  ...KIMI_PROFILES,
  ...CONTRACTED_FIXTURE_PROFILES,
];
