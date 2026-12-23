// Deterministic ledger account IDs, so creating an account is a race-free insert.
export type PlatformAccount =
  | 'EXTERNAL_PAYMENTS'
  | 'PROMO_FUNDING'
  | 'REVENUE_USAGE'
  | 'SUBSCRIPTION_DEFERRED'
  | 'REVENUE_SUBSCRIPTION'
  | 'BREAKAGE'
  | 'ADJUSTMENTS'
  | 'WRITE_OFF';

export type AccountRef =
  { platform: PlatformAccount } | { wallet: string; bucket: 'available' | 'reserved' };

export const platform = (kind: PlatformAccount): AccountRef => ({ platform: kind });
export const available = (workspaceId: string): AccountRef => ({
  wallet: workspaceId,
  bucket: 'available',
});
export const reserved = (workspaceId: string): AccountRef => ({
  wallet: workspaceId,
  bucket: 'reserved',
});

export function accountId(ref: AccountRef): string {
  return 'platform' in ref ? `platform:${ref.platform}` : `wallet:${ref.wallet}:${ref.bucket}`;
}
