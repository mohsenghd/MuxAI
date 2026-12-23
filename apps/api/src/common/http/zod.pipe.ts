// Validation at every boundary: `@Body(new ZodPipe(schema))`, `@Query(new ZodPipe(schema))`.
import type { PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { AppError } from '@muxai/contracts';

export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw AppError.badRequest('VALIDATION_ERROR', 'Request validation failed', {
        issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    return result.data;
  }
}
