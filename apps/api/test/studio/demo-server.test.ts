// MANUAL TOOL, skipped in normal runs: serves the API on :4130 for browser checks of Studio,
// with the real gateway, local demo provider and a real subscription bought with test payments.
// Start: STUDIO_DEMO_SERVER=1 STUDIO_DEMO_PASSWORD=... WEB_ORIGIN=http://localhost:3110
// STUDIO_DEMO_TOOLS=knowledge,audio limits what the fixture plan includes (default: every tool).
// With STUDIO_DEMO_SEED=1 it applies the demo seed instead of creating a fixture user, so the
// seeded members can be checked; credentials go to .local/demo-credentials-sol.txt.
// http://127.0.0.1:4131/plan?tools=knowledge moves the fixture member to a plan with just those
// tools. Stop it with any other request to http://127.0.0.1:4131.
import { createServer } from 'node:http';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { describe, it } from 'vitest';
import { findRepoRoot, loadEnv } from '@muxai/config';
import { planToolsOf } from '@muxai/contracts';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { runSeed } from '../../src/domains/ops/seed/run-seed.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { principalOf, setUpBilling } from './subscription.ts';

export const DEMO_EMAIL = 'studio-fixture@example.test';

/** Returns how to move the fixture member to a plan with other tools. */
async function createFixture(app: NestFastifyApplication): Promise<(tools: string[]) => Promise<void>> {
  const identity = app.get(IdentityProvisioningService);
  const user = await identity.ensureUser({
    email: DEMO_EMAIL,
    password: process.env.STUDIO_DEMO_PASSWORD!,
    name: 'Studio Fixture',
  });
  const workspace = await identity.ensureWorkspace({ name: 'Studio fixture workspace' });
  await identity.ensureMembership({ workspaceId: workspace.id, userId: user.id, role: 'ADMIN' });
  const billing = await setUpBilling(app);
  const tools = process.env.STUDIO_DEMO_TOOLS?.split(',');
  await billing.subscribe(principalOf(user.id, workspace.id), user.id, {
    allowancePerSeat: '20.000000000',
    ...(tools ? { tools: planToolsOf(tools) } : {}),
  });
  return async (next) => {
    const admin = principalOf(user.id, workspace.id);
    await billing.unassign(admin, user.id);
    await billing.subscribe(admin, user.id, { allowancePerSeat: '20.000000000', tools: planToolsOf(next) });
  };
}

describe.skipIf(!process.env.STUDIO_DEMO_SERVER)('studio demo server', () => {
  it(
    'serves until stopped',
    async () => {
      const env = loadEnv();
      if (!/\/muxai_test_\w+/.test(env.DATABASE_URL)) throw new Error('needs a muxai_test_<name> database');
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const { adapter, logger } = createHttpStack({ ...env, LOG_LEVEL: 'warn' });
      const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
      await configureApp(app, env, logger);
      await app.listen({ port: 4130, host: '127.0.0.1' });

      let changePlan: ((tools: string[]) => Promise<void>) | null = null;
      if (process.env.STUDIO_DEMO_SEED) {
        await runSeed(app, { credentialsFile: path.join(findRepoRoot(), '.local', 'demo-credentials-sol.txt') });
      } else {
        changePlan = await createFixture(app);
      }

      await new Promise<void>((resolve) => {
        const control = createServer((request, response) => {
          const url = new URL(request.url ?? '/', 'http://127.0.0.1');
          if (url.pathname === '/plan' && changePlan) {
            void changePlan((url.searchParams.get('tools') ?? '').split(',')).then(
              () => response.end('plan changed'),
              (error: unknown) => response.writeHead(500).end(String(error)),
            );
            return;
          }
          response.end('stopping');
          control.close();
          resolve();
        });
        control.listen(4131, '127.0.0.1');
      });
      await app.close();
    },
    60 * 60_000,
  );
});
