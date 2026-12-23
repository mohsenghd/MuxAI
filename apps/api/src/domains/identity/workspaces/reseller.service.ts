// Identity side of reselling. A reseller sees that a customer exists, never who is in it or which
// API keys it has.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  EVENT_BUS,
  type CreateCustomerRequest,
  type CreatedCustomer,
  type CreatedInvitation,
  type EventBus,
  type MailDelivery,
  type ResellerCustomerDto,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { Workspace } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditService } from '../audit/audit.service.ts';
import { lockWorkspace } from '../database.ts';
import { assertNotDeleted } from '../deletion/deletion.service.ts';
import { InvitationService } from '../invitations/invitation.service.ts';

function toCustomerDto(row: Workspace, adminMail: MailDelivery | null = null): ResellerCustomerDto {
  return { id: row.id, name: row.name, status: row.status, createdAt: row.createdAt.toISOString(), adminMail };
}

@Injectable()
export class ResellerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invitations: InvitationService,
    private readonly audit: AuditService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async listCustomers(resellerWorkspaceId: string): Promise<ResellerCustomerDto[]> {
    const [rows, mails] = await Promise.all([
      this.prisma.client.workspace.findMany({
        where: { resellerWorkspaceId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.invitations.adminMailOfEmptyCustomers(resellerWorkspaceId),
    ]);
    return rows.map((row) => toCustomerDto(row, mails.get(row.id)));
  }

  async createCustomer(principal: SessionPrincipal, input: CreateCustomerRequest): Promise<CreatedCustomer> {
    const created = await this.prisma.client.$transaction(async (tx) => {
      // The guard checked the capability, but it may have been withdrawn since.
      const reseller = await lockWorkspace(tx, principal.workspaceId);
      if (!reseller.is_reseller || reseller.status !== 'ACTIVE') throw AppError.forbidden();
      const workspace = await tx.workspace.create({ data: { name: input.name, resellerWorkspaceId: reseller.id } });
      await this.audit.recordIn(tx, {
        principal,
        workspaceId: workspace.id,
        action: 'workspace.created',
        targetType: 'workspace',
        targetId: workspace.id,
        metadata: { name: input.name, resellerWorkspaceId: reseller.id },
      });
      const adminInvitation = await this.invitations.createIn(tx, workspace.id, principal, {
        email: input.adminEmail,
        role: 'ADMIN',
      });
      return { customer: toCustomerDto(workspace, adminInvitation.invitation.mail), adminInvitation };
    });
    this.events.publish({ type: 'workspace.created', workspaceId: created.customer.id });
    return created;
  }

  /** Only while the customer is empty: afterwards membership is the customer's own business. */
  async replaceAdminInvitation(
    principal: SessionPrincipal,
    customerId: string,
    email: string,
  ): Promise<CreatedInvitation> {
    return this.prisma.client.$transaction(async (tx) => {
      const customer = await lockWorkspace(tx, customerId);
      if (customer.reseller_workspace_id !== principal.workspaceId) throw AppError.notFound('Workspace not found');
      await assertNotDeleted(tx, customerId);
      if ((await tx.membership.count({ where: { workspaceId: customerId } })) > 0) {
        throw AppError.conflict('CUSTOMER_ALREADY_ONBOARDED', 'The customer already has members');
      }
      return this.invitations.replaceAdminInvitation(tx, customerId, principal, email, 'all');
    });
  }
}
