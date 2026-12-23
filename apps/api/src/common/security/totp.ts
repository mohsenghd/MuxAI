// Time-based one-time passwords (RFC 6238: HMAC-SHA-1, 30 seconds, six digits), the variant every
// authenticator app supports.
import { createHmac, randomBytes } from 'node:crypto';
import { constantTimeEqual } from './crypto.ts';

const STEP_MS = 30_000;
const DIGITS = 6;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(bytes: Uint8Array): string {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? [])
    .map((chunk) => BASE32[parseInt(chunk.padEnd(5, '0'), 2)])
    .join('');
}

/** 160 bits, the length RFC 4226 recommends. */
export function newTotpSecret(): Buffer {
  return randomBytes(20);
}

export const totpStep = (now: Date): number => Math.floor(now.getTime() / STEP_MS);

export function totpCode(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const value = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(value % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The step a code belongs to: now, or one step off for clocks that differ. Newer than `after`. */
export function matchTotp(
  secret: Uint8Array,
  code: string,
  now: Date,
  after: number,
): number | null {
  const current = totpStep(now);
  let match: number | null = null;
  for (const step of [current - 1, current, current + 1])
    if (constantTimeEqual(totpCode(secret, step), code) && step > after) match ??= step;
  return match;
}

export function otpauthUrl(issuer: string, account: string, secret: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = `secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=30`;
  return `otpauth://totp/${label}?${query}`;
}
