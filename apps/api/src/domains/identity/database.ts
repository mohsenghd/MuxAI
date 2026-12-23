// Small transaction helpers of the identity domain.
import { AppError } from '@muxai/contracts';
import { Prisma } from '@muxai/database';

export interface LockedWorkspace {
  id: string;
  name: string;
  status: 'ACTIVE' | 'SUSPENDED';
  is_reseller: boolean;
  reseller_workspace_id: string | null;
}

/** Row locks in ID order, so concurrent callers cannot deadlock. Missing IDs are left out. */
export function lockWorkspaces(tx: Prisma.TransactionClient, ids: string[]): Promise<LockedWorkspace[]> {
  return tx.$queryRaw<LockedWorkspace[]>`
    SELECT id, name, status::text AS status, is_reseller, reseller_workspace_id FROM workspaces
    WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

export async function lockWorkspace(tx: Prisma.TransactionClient, id: string): Promise<LockedWorkspace> {
  const [workspace] = await lockWorkspaces(tx, [id]);
  if (!workspace) throw AppError.notFound('Workspace not found');
  return workspace;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
