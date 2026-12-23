// Creates a platform operator from the command line: the only way to get the first one on a live
// installation. Owner: ORION.
// Usage: node dist/create-operator.js --email <address> [--additional]
// The password comes from standard input: a hidden prompt on a terminal, otherwise one line.
// Exit code: 0 created, 1 refused (nothing changed), 2 could not run.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';
import { describeError } from './common/logging/redact.ts';
import { createOperatorCommand, Refusal } from './domains/identity/provisioning/create-operator-cli.ts';
import { IdentityProvisioningService } from './domains/identity/provisioning/identity-provisioning.service.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';

async function bootstrap(): Promise<void> {
  loadEnv(); // A configuration problem shows before the password prompt.
  await createOperatorCommand(
    process.argv.slice(2),
    { stdin: process.stdin, say: (text) => void process.stdout.write(text) },
    async (input) => {
      const app = await NestFactory.createApplicationContext(AppModule, {
        logger: createProcessLogger('error'),
        abortOnError: false,
      });
      try {
        return await app.get(IdentityProvisioningService, { strict: false }).createOperator(input);
      } finally {
        await app.close();
      }
    },
  );
}

bootstrap().then(
  () => process.exit(0),
  (error: unknown) => {
    const refused = error instanceof Refusal;
    console.error(`create-operator: ${refused ? error.message : describeError(error)}`);
    process.exit(refused ? 1 : 2);
  },
);
