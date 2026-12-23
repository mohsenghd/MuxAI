// Local demo credentials: generated once, kept in a git-ignored file, reused afterwards.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface UserCredential {
  /** null: the account existed before this file and its password is not known. */
  password: string | null;
  role: 'OPERATOR' | 'ADMIN' | 'MEMBER';
  workspaceId: string | null;
}

export interface KeyCredential {
  apiKeyId: string;
  secret: string;
}

export interface DemoCredentials {
  note: string;
  users: Record<string, UserCredential>;
  /** By workspace ID. */
  apiKeys: Record<string, KeyCredential>;
}

export class CredentialStore {
  readonly data: DemoCredentials;

  constructor(readonly file: string) {
    this.data = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as DemoCredentials)
      : {
          note: 'Local DEMO credentials generated on this machine. Never commit or share.',
          users: {},
          apiKeys: {},
        };
  }

  /** The stored password for this e-mail, or a new random one (not yet saved). */
  passwordFor(email: string, role: UserCredential['role'], workspaceId: string | null): string {
    const password = this.data.users[email]?.password ?? randomBytes(18).toString('base64url');
    this.data.users[email] = { password, role, workspaceId };
    return password;
  }

  /** Atomic, and only when the content changed. */
  save(): void {
    const content = `${JSON.stringify(this.data, null, 2)}\n`;
    if (existsSync(this.file) && readFileSync(this.file, 'utf8') === content) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const partial = `${this.file}.tmp`;
    writeFileSync(partial, content, { mode: 0o600 });
    renameSync(partial, this.file);
  }
}
