// A worker job acts as the member who asked for it, and only while they are still active.
import { AppError, BillingError, GatewayError } from '@muxai/contracts';
import type { DirectoryPort, SessionPrincipal } from '@muxai/contracts';

export async function jobPrincipal(
  directory: DirectoryPort,
  workspaceId: string,
  userId: string,
): Promise<SessionPrincipal | null> {
  const [workspace, members] = await Promise.all([
    directory.getWorkspace(workspaceId),
    directory.listMembers(workspaceId),
  ]);
  const member = members.find((m) => m.id === userId && m.status === 'ACTIVE');
  if (!workspace || workspace.status !== 'ACTIVE' || !member) return null;
  return {
    kind: 'session',
    userId,
    sessionId: 'studio-job',
    workspaceId,
    role: member.role,
    isPlatformOperator: false,
    workspaceIsReseller: workspace.isReseller,
  };
}

/** A code for the user; never the message of an internal error. */
export function failureCode(error: unknown): string {
  if (error instanceof GatewayError || error instanceof BillingError) {
    const billing = error.details.billingCode;
    return typeof billing === 'string' ? billing : error.code.toUpperCase();
  }
  return error instanceof AppError ? error.code : 'JOB_FAILED';
}
