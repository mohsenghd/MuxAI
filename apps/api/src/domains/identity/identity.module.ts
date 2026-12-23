// Identity domain module. The module is global: other domains inject its ports by token
// (`@Inject(DIRECTORY_PORT)`) and never import its services or tables. The exception is
// IdentityProvisioningService, exported for the seed and for tests.
import { Global, Module } from '@nestjs/common';
import { ACCESS_PORT, AUDIT_PORT, DIRECTORY_PORT, NOTIFICATION_PORT } from '@muxai/contracts';
import { PrincipalResolver } from '../../common/auth/principal-resolver.ts';
import { AccountController } from './account/account.controller.ts';
import { AccountService } from './account/account.service.ts';
import { ActivityService } from './activity/activity.service.ts';
import { AdminIdentityController } from './admin/admin.controller.ts';
import { AdminService } from './admin/admin.service.ts';
import { ApiKeyController } from './api-keys/api-key.controller.ts';
import { ApiKeyService } from './api-keys/api-key.service.ts';
import { ApiKeyVerifier } from './api-keys/api-key-verifier.ts';
import { AuditQueryService } from './audit/audit-query.service.ts';
import { AuditService } from './audit/audit.service.ts';
import { AttemptLimiter } from './auth/attempt-limiter.ts';
import { AuthController } from './auth/auth.controller.ts';
import { AuthService } from './auth/auth.service.ts';
import { IdentityPrincipalResolver } from './auth/identity-principal-resolver.ts';
import { OneTimeLinks } from './auth/one-time-links.ts';
import { PasswordService } from './auth/password.service.ts';
import { SecondFactorController } from './auth/second-factor.controller.ts';
import { SecondFactorService } from './auth/second-factor.service.ts';
import { SessionCookies } from './auth/session-cookies.ts';
import { SessionService } from './auth/session.service.ts';
import { SignInLimiter } from './auth/sign-in-limiter.ts';
import { AccessService } from './directory/access.service.ts';
import { DirectoryService } from './directory/directory.service.ts';
import {
  AccountDeletionController,
  AdminDeletionController,
  WorkspaceDeletionController,
} from './deletion/deletion.controller.ts';
import { DeletionService } from './deletion/deletion.service.ts';
import { InvitationService } from './invitations/invitation.service.ts';
import { IdentityPurgeJob } from './jobs/purge.job.ts';
import { SendMailJob } from './jobs/send-mail.job.ts';
import { mailPortProvider } from './mail/mail-drivers.ts';
import { KeyRotationService } from './keys/key-rotation.service.ts';
import { MailQueue } from './mail/mail-queue.ts';
import { NotificationController } from './notifications/notification.controller.ts';
import { NotificationService } from './notifications/notification.service.ts';
import { PlatformNotifications } from './notifications/platform-notifications.ts';
import { IdentityProvisioningService } from './provisioning/identity-provisioning.service.ts';
import { AccessRequestService } from './public/access-request.service.ts';
import { DevMailboxController } from './public/dev-mailbox.controller.ts';
import { PublicIdentityController } from './public/public.controller.ts';
import { MemberService } from './workspaces/member.service.ts';
import { ResellerLinks } from './workspaces/reseller-links.ts';
import { ResellerCustomerController } from './workspaces/reseller.controller.ts';
import { ResellerService } from './workspaces/reseller.service.ts';
import { WorkspaceAdminController, WorkspaceController } from './workspaces/workspace.controller.ts';
import { WorkspaceService } from './workspaces/workspace.service.ts';

@Global()
@Module({
  controllers: [
    AuthController,
    SecondFactorController,
    AccountController,
    PublicIdentityController,
    WorkspaceController,
    WorkspaceAdminController,
    ApiKeyController,
    NotificationController,
    ResellerCustomerController,
    AdminIdentityController,
    DevMailboxController,
    AccountDeletionController,
    WorkspaceDeletionController,
    AdminDeletionController,
  ],
  providers: [
    PasswordService,
    AttemptLimiter,
    SignInLimiter,
    SecondFactorService,
    KeyRotationService,
    ActivityService,
    SessionCookies,
    OneTimeLinks,
    SessionService,
    AuthService,
    ApiKeyVerifier,
    ApiKeyService,
    AuditService,
    AuditQueryService,
    AccountService,
    InvitationService,
    WorkspaceService,
    MemberService,
    ResellerLinks,
    ResellerService,
    AdminService,
    AccessRequestService,
    DeletionService,
    IdentityPurgeJob,
    mailPortProvider,
    MailQueue,
    SendMailJob,
    IdentityProvisioningService,
    PlatformNotifications,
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
