// Infrastructure injection tokens. Cross-domain port tokens live in @muxai/contracts.
export const ENV = Symbol.for('muxai.Env');
export const REDIS = Symbol.for('muxai.Redis');
/** 'api' | 'worker' — which entrypoint booted this process. */
export const PROCESS_ROLE = Symbol.for('muxai.ProcessRole');
export type ProcessRole = 'api' | 'worker';
