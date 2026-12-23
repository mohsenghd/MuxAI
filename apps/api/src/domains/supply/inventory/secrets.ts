// Secrets in import files, on top of what is recognized in any text.
// A short password in a notes cell cannot be recognized; the import screen has to say so.
import { looksLikeSecret } from '../../../common/security/secret-text.ts';

export { looksLikeBrowserSession, looksLikeSecret } from '../../../common/security/secret-text.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Stricter, for files: also any long run of mixed letters and digits that is not a UUID. */
export const looksLikeSecretCell = (text: string): boolean =>
  looksLikeSecret(text) ||
  text
    .split(/[\s|,;]+/)
    .some(
      (word) =>
        /^[\w+/=.~-]{32,}$/.test(word) &&
        /\d/.test(word) &&
        /[a-z]/i.test(word) &&
        !UUID.test(word),
    );

const SECRET_COLUMN =
  /pass(word|wd|code|phrase)|^pass$|pwd|cookie|session|token|secret|credential|(api|access|private|auth)key|bearer|authorization|login|totp|^otp$|recoverycode|رمز|گذرواژه|پسورد|کوکی|توکن/u;

export const isSecretColumn = (name: string): boolean =>
  SECRET_COLUMN.test(name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
