// The gateway remembers models, routes and provider settings between requests, but no row that
// differs from the database: any write counts, also one that no service of ours made.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { CatalogService } from '../../src/domains/gateway/catalog.service.ts';
import { startHarness, type Harness } from './harness.ts';

const MODEL = 'muxai-demo-small';
const ROUTE = 'route_demo_small';
let h: Harness;
let catalog: CatalogService;
beforeAll(async () => {
  h = await startHarness();
  catalog = h.app.get(CatalogService);
});
afterAll(() => h.app.close());

const sql = (text: string) => h.prisma.$executeRawUnsafe(text);
const route = async () => {
  const model = await catalog.findModel(MODEL);
  return model?.routes.find(({ routeId }) => routeId === ROUTE);
};

it('reads the rows once while nothing changes', async () => {
  await catalog.findModel(MODEL);
  const read = vi.spyOn(h.prisma.aiModel, 'findFirst');
  await Promise.all([catalog.findModel(MODEL), catalog.findModel(MODEL)]);
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
});

it('sees every edit in the very next request, without being told', async () => {
  const before = (await catalog.findModel(MODEL))!;
  const provider = (await route())!.providerId;
  // Plain SQL: no service, no event and no new `updated_at`.
  await sql(`UPDATE provider_routes SET total_timeout_ms = 1234 WHERE id = '${ROUTE}'`);
  expect((await route())?.totalTimeoutMs).toBe(1234);
  await sql(`UPDATE provider_routes SET total_timeout_ms = 60000 WHERE id = '${ROUTE}'`);
  expect((await route())?.totalTimeoutMs).toBe(60_000);

  await sql(`UPDATE gateway_providers SET enabled = false WHERE id = '${provider}'`);
  expect((await route())?.enabled).toBe(false);
  await sql(`UPDATE gateway_providers SET enabled = true WHERE id = '${provider}'`);
  expect((await route())?.enabled).toBe(true);

  await sql(`UPDATE ai_models SET max_output_tokens = 77 WHERE id = '${MODEL}'`);
  expect((await catalog.findModel(MODEL))?.maxOutputTokens).toBe(77);
  await sql(`UPDATE ai_models SET enabled = false WHERE id = '${MODEL}'`);
  expect(await catalog.findModel(MODEL)).toBeNull();
  await sql(
    `UPDATE ai_models SET enabled = true, max_output_tokens = ${before.maxOutputTokens ?? 'NULL'} WHERE id = '${MODEL}'`,
  );
  expect((await catalog.findModel(MODEL))?.maxOutputTokens).toBe(before.maxOutputTokens);

  const data = {
    id: 'r_new',
    modelId: MODEL,
    providerId: provider,
    upstreamModel: 'x',
    priority: 9,
  };
  await h.prisma.providerRoute.create({ data });
  expect((await catalog.findModel(MODEL))?.routes).toHaveLength(before.routes.length + 1);
  await h.prisma.providerRoute.delete({ where: { id: data.id } });
  expect((await catalog.findModel(MODEL))?.routes).toHaveLength(before.routes.length);
});
