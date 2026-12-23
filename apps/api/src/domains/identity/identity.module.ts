// Identity domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(DIRECTORY_PORT)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';
import { DIRECTORY_PORT, ACCESS_PORT, AUDIT_PORT, NOTIFICATION_PORT } from '@muxai/contracts';
import { notImplementedPort } from '../../common/not-implemented.ts';

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: DIRECTORY_PORT, useValue: notImplementedPort('DirectoryPort') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: ACCESS_PORT, useValue: notImplementedPort('AccessPort') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: AUDIT_PORT, useValue: notImplementedPort('AuditPort') },
    // Stub: replace `useValue` with the real implementation (`useClass` / `useExisting`).
    { provide: NOTIFICATION_PORT, useValue: notImplementedPort('NotificationPort') },
  ],
  exports: [DIRECTORY_PORT, ACCESS_PORT, AUDIT_PORT, NOTIFICATION_PORT],
})
export class IdentityDomainModule {}
