import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialVault } from '../../src/domains/gateway/credential-vault.ts';

const key = () => randomBytes(32).toString('base64');

describe('credential key rotation', () => {
  it('reads with a previous key and writes with the current one', () => {
    const [old, older, current] = [key(), key(), key()];
    const blob = CredentialVault.fromEnv({ CREDENTIALS_ENCRYPTION_KEY: old }).seal('p', { a: '1' });
    const rotated = CredentialVault.fromEnv({
      CREDENTIALS_ENCRYPTION_KEY: current,
      CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: ` ${older} , ${old},`,
    });
    expect(rotated.open('p', blob)).toEqual({ a: '1' });

    const resealed = rotated.seal('p', rotated.open('p', blob));
    const later = CredentialVault.fromEnv({ CREDENTIALS_ENCRYPTION_KEY: current });
    expect(later.open('p', resealed)).toEqual({ a: '1' });
    expect(() => later.open('p', blob)).toThrow('not configured');
  });

  it('refuses a malformed previous key at startup', () => {
    expect(() =>
      CredentialVault.fromEnv({
        CREDENTIALS_ENCRYPTION_KEY: key(),
        CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: 'short',
      }),
    ).toThrow('32 bytes');
  });
});
