// Small transaction helpers of the identity domain.
//
// Lock order of every identity transaction, so that two of them wait for each other and never
// deadlock:
//   1. workspaces, in ID order
//   2. users, in ID order
//   3. everything that belongs to a user or a workspace: memberships, invitations, API keys,
//      reset links, the second factor and its recovery codes, sessions
// A foreign key locks as well: writing the active workspace of a session or inserting a session
// takes the workspace and the user. A transaction that does so after touching a row of step 3 takes
// them at its start, with the helpers below. Revoking sessions locks nothing but the sessions.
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

/**
 * Keeps the workspaces a user's session can be opened in or moved to until the end of the
 * transaction. Sign-ins do not wait for each other here, only for a change by an administrator.
 */
export async function shareWorkspacesOf(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id
    WHERE m.user_id = ${userId} ORDER BY w.id FOR KEY SHARE OF w`;
}

export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
