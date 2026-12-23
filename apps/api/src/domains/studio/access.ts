// Who may see and change shared Studio resources (documents, assistants). The filter goes into
// the query itself; a row that is not readable is indistinguishable from a missing one.
import type { SessionPrincipal } from '@muxai/contracts';

export const readableBy = (principal: SessionPrincipal) => ({
  workspaceId: principal.workspaceId,
  OR: [{ visibility: 'WORKSPACE' as const }, { ownerUserId: principal.userId }],
});

/** The owner, or a workspace admin for something shared with the workspace. */
export function mayManage(
  principal: SessionPrincipal,
  row: { ownerUserId: string; visibility: 'PRIVATE' | 'WORKSPACE' },
): boolean {
  return row.ownerUserId === principal.userId || (row.visibility === 'WORKSPACE' && principal.role === 'ADMIN');
}
