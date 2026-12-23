// HTTP DTOs of the ops domain (health, metrics). File owner: ATLAS.
import { z } from 'zod';

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), z.object({ ok: z.boolean(), detail: z.string().optional() })).optional(),
});
export type Health = z.infer<typeof healthSchema>;
