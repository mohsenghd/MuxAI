// For bodies with words of a person: they are stored in the clear, shown again and kept in the audit
// log for ever. Every text of the body is checked, names included, so a new field is covered without
// anybody remembering it. Not for bodies that carry a secret on purpose (credentials, sign-in).
import { AppError } from '@muxai/contracts';
import { identifierLooksLikeSecret, looksLikeSecret } from '../security/secret-text.ts';
import { ZodPipe } from './zod.pipe.ts';

export class OperatorTextPipe<T> extends ZodPipe<T> {
  override transform(value: unknown): T {
    const body = super.transform(value);
    const field = secretField(body, []);
    // Names the field, never the text.
    if (field !== null)
      throw AppError.badRequest('SECRET_NOT_ALLOWED', 'This text looks like a secret.', { field });
    return body;
  }
}

const IDENTIFIER = /(Id|Ids|Key)$/;
/** Of a list only, e.g. `allowedModels`. */
const IDENTIFIER_LIST = /Models$/;

function secretField(value: unknown, path: string[]): string | null {
  if (typeof value === 'string') {
    // The last name on the way: `accountIds.0` is an identifier like `accountId`.
    const name = path.findLast((part) => !/^\d+$/.test(part)) ?? '';
    const listed = name !== path.at(-1);
    const isIdentifier = IDENTIFIER.test(name) || (listed && IDENTIFIER_LIST.test(name));
    const isSecret = isIdentifier ? identifierLooksLikeSecret : looksLikeSecret;
    return isSecret(value) ? path.join('.') : null;
  }
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, inner] of Object.entries(value)) {
    const found = secretField(inner, [...path, key]);
    if (found !== null) return found;
  }
  return null;
}
