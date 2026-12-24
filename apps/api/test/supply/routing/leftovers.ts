// The suites share one database when they run together. A test with the real domains needs the
// synthetic catalogue in service and no supply of another suite behind the same models.
import { SUPPLY_CAPACITY_PORT, type SupplyCapacityPort } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import type { TestApp } from '../../identity/helpers.ts';

/** Returns the synthetic provider, and the capacity invariants that this suite has broken. */
export async function startAlone(t: TestApp) {
  const { providerId } = await t.app.get(SyntheticCatalogService).ensure();
  const models = { in: SYNTHETIC_MODELS.map(({ id }) => id) };
  await t.db.gatewayProvider.update({ where: { id: providerId }, data: { enabled: true } });
  await t.db.aiModel.updateMany({ where: { id: models }, data: { enabled: true } });
  await t.db.providerRoute.updateMany({
    where: { modelId: models, providerId },
    data: { enabled: true },
  });
  await t.db.providerRoute.updateMany({
    where: { modelId: models, providerId: { not: providerId } },
    data: { enabled: false },
  });
  await t.db.supplyAccount.updateMany({ where: { providerId }, data: { routingEnabled: false } });

  // Suites of the engine alone leave reservations that no request and no attempt belongs to.
  const capacity = t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  const found = async () => (await capacity.invariants()).map((row) => JSON.stringify(row));
  const before = new Set(await found());
  return {
    providerId,
    brokenInvariants: async () => (await found()).filter((row) => !before.has(row)),
  };
}
