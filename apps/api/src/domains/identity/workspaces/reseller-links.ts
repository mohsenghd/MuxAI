// The one-level reseller structure. Every rule is checked under row locks; the CHECK constraint
// workspaces_reseller_one_level backs them up in the database.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { lockWorkspace, lockWorkspaces } from '../database.ts';

@Injectable()
export class ResellerLinks {
  /** Returns whether anything changed. */
  async setReseller(tx: Prisma.TransactionClient, workspaceId: string, isReseller: boolean): Promise<boolean> {
    const workspace = await lockWorkspace(tx, workspaceId);
    if (workspace.is_reseller === isReseller) return false;
    if (isReseller && workspace.reseller_workspace_id) {
      throw AppError.conflict('RESELLER_NESTING', 'A customer of a reseller cannot be a reseller');
    }
    if (!isReseller && (await tx.workspace.count({ where: { resellerWorkspaceId: workspaceId } })) > 0) {
      throw AppError.conflict('RESELLER_HAS_CUSTOMERS', 'The reseller still has customers');
    }
    await tx.workspace.update({ where: { id: workspaceId }, data: { isReseller } });
    return true;
  }

  /** Moving a customer between resellers takes an explicit unlink first. */
  async link(tx: Prisma.TransactionClient, resellerId: string, customerId: string): Promise<boolean> {
    if (resellerId === customerId) {
      throw AppError.conflict('RESELLER_NESTING', 'A workspace cannot be its own reseller');
    }
    const rows = await lockWorkspaces(tx, [resellerId, customerId]);
    const reseller = rows.find((r) => r.id === resellerId);
    const customer = rows.find((r) => r.id === customerId);
    if (!reseller || !customer) throw AppError.notFound('Workspace not found');
    if (!reseller.is_reseller) throw AppError.conflict('NOT_A_RESELLER', 'The parent workspace is not a reseller');
    if (customer.is_reseller) {
      throw AppError.conflict('RESELLER_NESTING', 'A reseller cannot be a customer of another reseller');
    }
    if (customer.reseller_workspace_id === resellerId) return false;
    if (customer.reseller_workspace_id) {
      throw AppError.conflict('ALREADY_LINKED', 'The workspace already belongs to another reseller');
    }
    await tx.workspace.update({ where: { id: customerId }, data: { resellerWorkspaceId: resellerId } });
    return true;
  }

  /** Returns the former reseller, or null when there was none. */
  async unlink(tx: Prisma.TransactionClient, customerId: string): Promise<string | null> {
    const customer = await lockWorkspace(tx, customerId);
    if (!customer.reseller_workspace_id) return null;
    await tx.workspace.update({ where: { id: customerId }, data: { resellerWorkspaceId: null } });
    return customer.reseller_workspace_id;
  }
}
