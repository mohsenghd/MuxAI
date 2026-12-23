// What every test file of one database shares: the single settings row, and the volume discounts (one
// that is in force raises the minimum public price of every model, whoever's it is).
import type { PrismaClient } from '@muxai/database';

/** Call before a file changes anything; the returned function puts everything back. */
export async function keepSharedState(db: PrismaClient): Promise<() => Promise<void>> {
  const settings = await db.billingSettings.findUnique({ where: { id: 'default' } });
  const before = await discountsInForce(db);
  return async () => {
    await db.billingSettings.deleteMany();
    if (settings) await db.billingSettings.create({ data: settings });
    const added = [...(await discountsInForce(db))].filter((scope) => !before.has(scope));
    // Append-only: an empty schedule ends the one before it.
    for (const scopeWorkspaceId of added) {
      await db.volumeDiscountVersion.create({
        data: { scopeWorkspaceId, tiers: [], createdAt: new Date() },
      });
    }
  };
}

/** Workspaces whose newest schedule grants something; `null` is the general one. */
async function discountsInForce(db: PrismaClient): Promise<Set<string | null>> {
  const newest = await db.$queryRaw<{ scope: string | null; tiers: unknown[] }[]>`
    SELECT DISTINCT ON (scope_workspace_id) scope_workspace_id AS scope, tiers
    FROM volume_discount_versions ORDER BY scope_workspace_id, sequence DESC`;
  return new Set(newest.filter(({ tiers }) => tiers.length > 0).map(({ scope }) => scope));
}
