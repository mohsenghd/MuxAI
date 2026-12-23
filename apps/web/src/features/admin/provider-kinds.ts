import type { ProviderKindDto } from '@muxai/contracts';

/** Kinds that can be connected here. The demo kind exists only in DEMO mode, and anything else counts as live. */
export function connectableKinds(kinds: ProviderKindDto[], mode: 'demo' | 'live' | undefined): ProviderKindDto[] {
  return kinds.filter((k) => k.availability === 'available' || (k.availability === 'demo_only' && mode === 'demo'));
}
