// Envelope and pagination for the session-authenticated `/api` surface.
//   success: { data: T }            list: { data: T[], nextCursor: string | null }
//   failure: { error: { code, message, details? } }
import { z } from 'zod';

export const SESSION_COOKIE = 'muxai_session';
/** Required on every state-changing `/api` request; value comes from GET /api/me. */
export const CSRF_HEADER = 'x-muxai-csrf';
export const REQUEST_ID_HEADER = 'x-request-id';

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorSchema>;

export const pageQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

export interface ApiData<T> {
  data: T;
}
export interface ApiPage<T> {
  data: T[];
  nextCursor: string | null;
}

export const isoDateTime = z.string().datetime({ offset: true });
export const localeSchema = z.enum(['fa', 'en']);
export type Locale = z.infer<typeof localeSchema>;
export const modeSchema = z.enum(['demo', 'live']);
export type MuxaiMode = z.infer<typeof modeSchema>;

/** GET /api/meta (public). */
export const metaSchema = z.object({
  mode: modeSchema,
  version: z.string(),
  /** Outgoing mail. With "smtp", invitation and reset links are mailed and never returned. */
  mail: z.enum(['none', 'smtp']).default('none'),
});
export type Meta = z.infer<typeof metaSchema>;
