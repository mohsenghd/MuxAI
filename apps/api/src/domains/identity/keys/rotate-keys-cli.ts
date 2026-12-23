// Command line of rotate-keys.ts: arguments, report and exit code.
import type { CredentialVaultPort } from '@muxai/contracts';
import type { KeyRotationService } from './key-rotation.service.ts';

export const USAGE = 'usage: rotate-keys credentials [--check] | rotate-keys api-keys';
const LISTED = 20;

export type RotationCommand = { kind: 'credentials'; check: boolean } | { kind: 'api-keys' };

export function parseRotation(argv: readonly string[]): RotationCommand | null {
  const [kind, option, ...rest] = argv;
  if (rest.length > 0) return null;
  if (kind === 'api-keys' && option === undefined) return { kind };
  if (kind === 'credentials' && (option === undefined || option === '--check'))
    return { kind, check: option === '--check' };
  return null;
}

/** Returns true when nothing depends on a previous key any more. */
export async function rotateKeys(
  command: RotationCommand,
  service: KeyRotationService,
  currentKeyOnly: () => CredentialVaultPort,
  say: (line: string) => void,
): Promise<boolean> {
  if (command.kind === 'api-keys') {
    const { current, previous } = await service.apiKeys();
    say(`API keys under the current pepper: ${current}`);
    say(`API keys not used since the pepper changed: ${previous.length}`);
    for (const key of previous.slice(0, LISTED))
      say(`  ${key.id}  workspace ${key.workspaceId}  last used ${key.lastUsedAt ?? 'never'}`);
    if (previous.length > LISTED) say(`  and ${previous.length - LISTED} more`);
    say(
      previous.length === 0
        ? 'API_KEY_PEPPER_PREVIOUS can be removed.'
        : 'Keep API_KEY_PEPPER_PREVIOUS: without it these keys stop working.',
    );
    return previous.length === 0;
  }
  const { check } = command;
  const reports = await service.credentials(currentKeyOnly(), { check });
  for (const { column, current, old, unreadable } of reports) {
    say(`${column}: ${current} current, ${old} ${check ? 'to encrypt again' : 'encrypted again'}, ${unreadable.length} unreadable`);
    for (const id of unreadable) say(`  unreadable: ${id}`);
  }
  // A process still running with the old configuration may have written meanwhile.
  const left = check ? reports : await service.credentials(currentKeyOnly(), { check: true });
  const done = left.every((report) => report.old === 0 && report.unreadable.length === 0);
  say(
    done
      ? 'CREDENTIALS_ENCRYPTION_KEY_PREVIOUS can be removed.'
      : 'Keep CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: something is not under the current key.',
  );
  return done;
}
