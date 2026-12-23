// Provider credentials at rest: AES-256-GCM.
// Blob: version (1) | key ID (8) | nonce (12) | tag (16) | ciphertext. The provider ID is bound as
// additional data, so a blob copied to another provider row does not open.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Env } from '@muxai/config';

const VERSION = 1;
const NONCE_AT = 9;
const TAG_AT = 21;
const DATA_AT = 37;
const credentialsSchema = z.record(z.string(), z.string());

export class CredentialVault {
  private readonly keys: { id: Buffer; key: Buffer }[];

  static fromEnv(
    env: Pick<Env, 'CREDENTIALS_ENCRYPTION_KEY' | 'CREDENTIALS_ENCRYPTION_KEY_PREVIOUS'>,
  ): CredentialVault {
    const previous = (env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter((key) => key !== '');
    return new CredentialVault([env.CREDENTIALS_ENCRYPTION_KEY, ...previous]);
  }

  /** The first key encrypts; every key can decrypt, which allows rotation. */
  constructor(base64Keys: readonly string[]) {
    this.keys = base64Keys.map((value) => {
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32)
        throw new Error('credential encryption keys must be 32 bytes in base64');
      return { id: createHash('sha256').update(key).digest().subarray(0, 8), key };
    });
    if (this.keys.length === 0) throw new Error('no credential encryption key');
  }

  seal(providerId: string, credentials: Record<string, string>): Uint8Array<ArrayBuffer> {
    const [current] = this.keys;
    if (!current) throw new Error('no credential encryption key');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', current.key, nonce);
    const header = Buffer.concat([Buffer.from([VERSION]), current.id]);
    cipher.setAAD(additionalData(header, providerId));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(credentials), 'utf8'),
      cipher.final(),
    ]);
    return new Uint8Array(Buffer.concat([header, nonce, cipher.getAuthTag(), data]));
  }

  /** Throws when the key is unknown or the blob was altered. The message carries no secret. */
  open(providerId: string, blob: Uint8Array): Record<string, string> {
    const bytes = Buffer.from(blob);
    if (bytes.length <= DATA_AT || bytes[0] !== VERSION)
      throw new Error('unknown credential format');
    const header = bytes.subarray(0, NONCE_AT);
    const match = this.keys.find((entry) => entry.id.equals(header.subarray(1)));
    if (!match) throw new Error('credentials were encrypted with a key that is not configured');
    const decipher = createDecipheriv('aes-256-gcm', match.key, bytes.subarray(NONCE_AT, TAG_AT));
    decipher.setAAD(additionalData(header, providerId));
    decipher.setAuthTag(bytes.subarray(TAG_AT, DATA_AT));
    try {
      const text =
        decipher.update(bytes.subarray(DATA_AT), undefined, 'utf8') + decipher.final('utf8');
      return credentialsSchema.parse(JSON.parse(text));
    } catch {
      throw new Error('credentials could not be decrypted');
    }
  }
}

function additionalData(header: Buffer, providerId: string): Buffer {
  return Buffer.concat([header, Buffer.from(providerId, 'utf8')]);
}

/** Last four characters, only when they reveal a small part of the value. */
export function credentialHint(value: string): string | null {
  return value.length >= 12 ? value.slice(-4) : null;
}
