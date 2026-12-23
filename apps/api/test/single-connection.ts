// A Prisma pool of one connection. A query that does not go through the handle of the transaction
// around it then waits for a connection that this transaction holds, and the call fails with every
// run (P2028 after the transaction timeout) instead of only under load.
//
// Use it on the builder before `compile()`: `withSingleConnection(Test.createTestingModule(...))`.
// Suites on `startTestApp` pass `singleConnection: true`.
import type { TestingModuleBuilder } from '@nestjs/testing';
import type { Env } from '@muxai/config';
import { PrismaService } from '../src/common/prisma.service.ts';
import { ENV } from '../src/common/tokens.ts';
import type { TestApp } from './identity/helpers.ts';
import { listRoutes } from './isolation/route-map.ts';

export function withSingleConnection(builder: TestingModuleBuilder): TestingModuleBuilder {
  return builder
    .overrideProvider(PrismaService)
    .useFactory({ factory: (env: Env) => new PrismaService(env, 1), inject: [ENV] });
}

/** Routes of these controllers that change something and have not answered with success yet. */
export function unservedWrites(t: TestApp, controllers: readonly string[]): string[] {
  return listRoutes(t)
    .filter(({ method, controller }) => method !== 'GET' && controllers.includes(controller))
    .map(({ name }) => name)
    .filter((name) => !t.served?.has(name));
}
