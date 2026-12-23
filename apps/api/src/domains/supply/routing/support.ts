import { AppError } from '@muxai/contracts';
import type { AllowedAction, DirectoryPort, ReasonCode } from '@muxai/contracts';

export const refused = (action: string, reason: ReasonCode): AppError =>
  AppError.conflict('SUPPLY_ACTION_REFUSED', 'This action is not possible now.', {
    action,
    reason,
  });

export const actionOf = (action: string, reason: ReasonCode | null): AllowedAction =>
  reason ? { action, allowed: false, disabledReason: reason } : { action, allowed: true };

export type NamedUser = { userId: string; name: string | null };

/** Turns user IDs into names; `null` name = the user is unknown. */
export async function userNames(
  directory: DirectoryPort,
  ids: readonly (string | null)[],
): Promise<(id: string | null) => NamedUser | null> {
  const wanted = [...new Set(ids.filter((id) => id !== null))];
  const users = wanted.length === 0 ? [] : await directory.getUsers(wanted);
  const names = new Map(users.map((user) => [user.id, user.name]));
  return (id) => (id === null ? null : { userId: id, name: names.get(id) ?? null });
}
