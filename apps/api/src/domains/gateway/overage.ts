// RouteAttempt.overage as it is kept with the attempt, so that an unconfirmed settlement can be
// repeated with the same split.
import { z } from 'zod';
import { normalizedUsageSchema, OVERAGE_SPLITS } from '@muxai/contracts';
import type { RouteAttempt } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { parseUnitPrices } from './catalog.service.ts';

type Overage = NonNullable<RouteAttempt['overage']>;

export const storedOverage = ({
  split,
  usage,
  heldCost,
  unitCosts,
}: Overage): Prisma.InputJsonObject => ({
  split,
  usage: usage && { ...usage },
  heldCost: String(heldCost),
  unitCosts:
    unitCosts &&
    Object.fromEntries(Object.entries(unitCosts).map(([key, value]) => [key, String(value)])),
});

const schema = z.object({
  split: z.enum(OVERAGE_SPLITS),
  usage: normalizedUsageSchema.nullable(),
  heldCost: z.string().regex(/^\d{1,30}$/),
  unitCosts: z.unknown(),
});

export function readOverage(stored: unknown): Overage {
  const { split, usage, heldCost, unitCosts } = schema.parse(stored);
  return {
    split,
    usage,
    heldCost: BigInt(heldCost),
    unitCosts: unitCosts === null ? null : parseUnitPrices(unitCosts),
  };
}
