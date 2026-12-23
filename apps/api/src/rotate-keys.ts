// Moves stored data to new server keys. Owner: ORION. Procedure: docs/operations.md, "Keys".
// Usage: node dist/rotate-keys.js credentials [--check]   encrypts every stored credential again
//        node dist/rotate-keys.js api-keys                shows which API keys use an old pepper
// Exit code: 0 no previous key is needed any more, 1 it still is, 2 could not run.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';
import { describeError } from './common/logging/redact.ts';
import { CredentialVault } from './domains/gateway/credential-vault.ts';
import { KeyRotationService } from './domains/identity/keys/key-rotation.service.ts';
import { parseRotation, rotateKeys, USAGE } from './domains/identity/keys/rotate-keys-cli.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';

async function bootstrap(): Promise<number> {
  const command = parseRotation(process.argv.slice(2));
  if (!command) {
    console.error(USAGE);
    return 2;
  }
  const env = loadEnv();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: createProcessLogger('error'),
    abortOnError: false,
  });
  try {
    const done = await rotateKeys(
      command,
      app.get(KeyRotationService, { strict: false }),
      () => new CredentialVault([env.CREDENTIALS_ENCRYPTION_KEY]),
      (line) => void process.stdout.write(`${line}\n`),
    );
    return done ? 0 : 1;
  } finally {
    await app.close();
  }
}

bootstrap().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`rotate-keys: ${describeError(error)}`);
    process.exit(2);
  },
);
