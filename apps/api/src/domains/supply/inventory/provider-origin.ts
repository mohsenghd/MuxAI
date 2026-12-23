// The address a stored key is sent to. It belongs to the gateway's provider row; the inventory reads
// it to show it to the operator and to refuse a key that was entered for another address.
import { AppError } from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import type { Tx } from './support.ts';

type Reader = Pick<Tx, 'gatewayProvider'>;

export async function originsOf(
  db: Reader,
  providerIds: readonly string[],
): Promise<Map<string, string>> {
  if (providerIds.length === 0) return new Map();
  const rows = await db.gatewayProvider.findMany({
    where: { id: { in: [...new Set(providerIds)] } },
    select: { id: true, baseUrl: true },
  });
  return new Map(rows.map((row) => [row.id, originOf(row.baseUrl)]));
}

/**
 * A provider moves to another address only while no supply credential exists for it, and the gateway
 * decides that under this lock. Always after the account row, never before it. The answer is the
 * address as committed by whoever held the lock before.
 */
export async function lockProviders(
  tx: Tx,
  providerIds: readonly string[],
): Promise<Map<string, string>> {
  const rows = await tx.$queryRaw<{ id: string; base_url: string }[]>`
    SELECT id, base_url FROM gateway_providers
    WHERE id IN (${Prisma.join([...providerIds])}) ORDER BY id FOR UPDATE`;
  return new Map(rows.map((row) => [row.id, originOf(row.base_url)]));
}

/** `expected` is `providerOrigin` of the account as the operator saw it. */
export function assertOrigin(expected: string | null | undefined, current: string | null): void {
  if (expected !== undefined && expected !== current)
    throw AppError.conflict(
      'PROVIDER_ORIGIN_CHANGED',
      'The connection now points to another address. Check it and enter the credential again.',
      { origin: current },
    );
}

function originOf(baseUrl: string): string {
  const origin = URL.canParse(baseUrl) ? new URL(baseUrl).origin : 'null';
  return origin === 'null' ? baseUrl : origin;
}
