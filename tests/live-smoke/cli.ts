// The opt-in live smoke command: `pnpm smoke:live`. It is run by hand, by the owner or with the
// owner's authorization for the day. Nothing else in this repository runs it. See README.md.
import { readFileSync } from 'node:fs';
import { decide, run } from './gate.ts';
import type { SmokeConfig } from './gate.ts';
import { liveProfiles } from './registry.ts';

const config = JSON.parse(
  readFileSync(new URL('./smoke.config.json', import.meta.url), 'utf8'),
) as SmokeConfig;

const decision = decide({
  env: process.env,
  config,
  profiles: liveProfiles(),
  now: new Date(),
});

if (!decision.ok) {
  console.error(`live smoke refused: ${decision.reason}. Nothing was called.`);
  process.exitCode = 2;
} else {
  const result = await run(decision.plan);
  for (const line of result.log) console.warn(line);
  console.warn(
    `live smoke ${decision.plan.profile.id}: ${result.succeeded} of ${decision.plan.requests} ` +
      `answered, ${result.attempts} attempt(s), counted spend ${result.spent} nano-USD of ` +
      `${decision.plan.budget}, ended: ${result.stopped}`,
  );
  process.exitCode = result.stopped === 'done' ? 0 : 1;
}
