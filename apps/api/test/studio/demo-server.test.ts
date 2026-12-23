// MANUAL TOOL, skipped in normal runs: serves the API on :4130 for browser checks of Studio,
// with the real gateway, local demo provider and a real subscription bought with test payments.
// Start: STUDIO_DEMO_SERVER=1 STUDIO_DEMO_PASSWORD=... WEB_ORIGIN=http://localhost:3110
// Stop it with any request to http://127.0.0.1:4131.
import { createServer } from 'node:http';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { describe, it } from 'vitest';
import { loadEnv } from '@muxai/config';
import { AppModule } from '../../src/app.module.ts';
import { configureApp, createHttpStack } from '../../src/common/http/configure-app.ts';
import { IdentityProvisioningService } from '../../src/domains/identity/provisioning/identity-provisioning.service.ts';
import { principalOf, setUpBilling } from './subscription.ts';

export const DEMO_EMAIL = 'studio-fixture@example.test';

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

      const identity = app.get(IdentityProvisioningService);
      const user = await identity.ensureUser({
        email: DEMO_EMAIL,
        password: process.env.STUDIO_DEMO_PASSWORD!,
        name: 'Studio Fixture',
      });
      const workspace = await identity.ensureWorkspace({ name: 'Studio fixture workspace' });
      await identity.ensureMembership({ workspaceId: workspace.id, userId: user.id, role: 'ADMIN' });
      const billing = await setUpBilling(app);
      await billing.subscribe(principalOf(user.id, workspace.id), user.id, { allowancePerSeat: '20.000000000' });

      await new Promise<void>((resolve) => {
        const control = createServer((_request, response) => {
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
