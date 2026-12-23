import { AppError } from '@muxai/contracts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { looksLikeSecret } from '../inventory/secrets.ts';

const FREE_TEXT = ['detail', 'reason', 'label', 'supplierKey'] as const;

/**
 * For bodies with words of an operator. They are stored in the clear and audited for ever, so text
 * that looks like a key or a login is refused; the answer names the field and never the text.
 */
export class OperatorTextPipe<T extends object> extends ZodPipe<T> {
  override transform(value: unknown): T {
    const body = super.transform(value);
    for (const field of FREE_TEXT) {
      const text: unknown = field in body ? body[field as keyof T] : null;
      if (typeof text === 'string' && looksLikeSecret(text))
        throw AppError.badRequest('SECRET_NOT_ALLOWED', 'This text looks like a secret.', {
          field,
        });
    }
    return body;
  }
}
