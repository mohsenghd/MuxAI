// API_KEY_PEPPER and its predecessors during a rotation. The first pepper makes new values; every
// one of them still checks old values.
import { hkdfSync } from 'node:crypto';
import type { Env } from '@muxai/config';
import { hmacSha256Hex } from './crypto.ts';

export type PepperEnv = Pick<Env, 'API_KEY_PEPPER'> & {
  /** Comma separated, newest first. */
  API_KEY_PEPPER_PREVIOUS?: string | undefined;
};
const MIN_LENGTH = 32;

export function peppers(env: PepperEnv): [string, ...string[]] {
  const previous = (env.API_KEY_PEPPER_PREVIOUS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  if (previous.some((value) => value.length < MIN_LENGTH))
    throw new Error(`API_KEY_PEPPER_PREVIOUS: every value needs at least ${MIN_LENGTH} characters`);
  return [env.API_KEY_PEPPER, ...previous];
}

/** Names a pepper in the database without revealing anything about it. */
export function pepperId(pepper: string): string {
  return hmacSha256Hex('muxai:pepper-id:v1', pepper).slice(0, 16);
}

/** A separate key per purpose, one per pepper in the same order. */
export function purposeKeys(env: PepperEnv, purpose: string): [Buffer, ...Buffer[]] {
  const [current, ...previous] = peppers(env);
  const derive = (pepper: string) => Buffer.from(hkdfSync('sha256', pepper, '', purpose, 32));
  return [derive(current), ...previous.map(derive)];
}
