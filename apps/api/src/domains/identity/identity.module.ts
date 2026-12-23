// Identity domain module. The module is global: other domains inject its ports by token
// (`@Inject(DIRECTORY_PORT)`) and never import its services or tables. The exception is
// IdentityProvisioningService, exported for the seed and for tests.
import { Global, Module } from '@nestjs/common';
import { ACCESS_PORT, AUDIT_PORT, DIRECTORY_PORT, NOTIFICATION_PORT } from '@muxai/contracts';
import { PrincipalResolver } from '../../common/auth/principal-resolver.ts';
import { ApiKeyController } from './api-keys/api-key.controller.ts';
import { ApiKeyService } from './api-keys/api-key.service.ts';
import { ApiKeyVerifier } from './api-keys/api-key-verifier.ts';
import { AuditService } from './audit/audit.service.ts';
import { AuthController } from './auth/auth.controller.ts';
import { AuthService } from './auth/auth.service.ts';
import { IdentityPrincipalResolver } from './auth/identity-principal-resolver.ts';
import { LoginLimiter } from './auth/login-limiter.ts';
import { PasswordService } from './auth/password.service.ts';
import { SessionService } from './auth/session.service.ts';
import { AccessService } from './directory/access.service.ts';
import { DirectoryService } from './directory/directory.service.ts';
import { NotificationService } from './notifications/notification.service.ts';
import { IdentityProvisioningService } from './provisioning/identity-provisioning.service.ts';

@Global()
@Module({
  controllers: [AuthController, ApiKeyController],
  providers: [
    PasswordService,
    LoginLimiter,
    SessionService,
    AuthService,
    ApiKeyVerifier,
    ApiKeyService,
    AuditService,
    IdentityProvisioningService,
    { provide: PrincipalResolver, useClass: IdentityPrincipalResolver },
    { provide: DIRECTORY_PORT, useClass: DirectoryService },
    { provide: ACCESS_PORT, useClass: AccessService },
    { provide: AUDIT_PORT, useExisting: AuditService },
    { provide: NOTIFICATION_PORT, useClass: NotificationService },
  ],
  exports: [
    PrincipalResolver,
    DIRECTORY_PORT,
    ACCESS_PORT,
    AUDIT_PORT,
    NOTIFICATION_PORT,
    IdentityProvisioningService,
  ],
})
export class IdentityDomainModule {}
