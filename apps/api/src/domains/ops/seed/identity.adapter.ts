// Every call the seed makes into the identity domain.
import type { INestApplicationContext } from '@nestjs/common';
import type { SessionPrincipal, WorkspaceRole } from '@muxai/contracts';
import { ApiKeyService } from '../../identity/api-keys/api-key.service.ts';
import { PasswordService } from '../../identity/auth/password.service.ts';
import { IdentityProvisioningService } from '../../identity/provisioning/identity-provisioning.service.ts';

export interface SeedUser {
  id: string;
  /** False when the account already existed with a different password. */
  passwordMatches: boolean;
}

export function identityAdapter(app: INestApplicationContext) {
  const provisioning = app.get(IdentityProvisioningService, { strict: false });
  const passwords = app.get(PasswordService, { strict: false });
  const keys = app.get(ApiKeyService, { strict: false });

  return {
    async ensureUser(input: { email: string; name: string; password: string; operator?: boolean }): Promise<SeedUser> {
      const user = await provisioning.ensureUser({
        email: input.email,
        name: input.name,
        password: input.password,
        isPlatformOperator: input.operator ?? false,
      });
      return { id: user.id, passwordMatches: await passwords.verify(user.passwordHash, input.password) };
    },
    async ensureWorkspace(id: string, name: string): Promise<void> {
      await provisioning.ensureWorkspace({ id, name });
    },
    async ensureMembership(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void> {
      await provisioning.ensureMembership({ workspaceId, userId, role });
    },
    setReseller: (workspaceId: string) => provisioning.setReseller(workspaceId, true),
    linkCustomer: (resellerId: string, customerId: string) => provisioning.linkCustomer(resellerId, customerId),
    listApiKeys: (workspaceId: string) => keys.list(workspaceId),
    async createApiKey(principal: SessionPrincipal, name: string): Promise<{ apiKeyId: string; secret: string }> {
      const created = await keys.create(principal.workspaceId, principal, { name });
      return { apiKeyId: created.apiKey.id, secret: created.secret };
    },
    async setApiKeySpendingLimit(principal: SessionPrincipal, apiKeyId: string, limit: string): Promise<void> {
      await keys.update(principal.workspaceId, principal, apiKeyId, { spendingLimit: limit });
    },
    revokeApiKey: (principal: SessionPrincipal, apiKeyId: string) =>
      keys.revoke(principal.workspaceId, principal, apiKeyId),
  };
}
