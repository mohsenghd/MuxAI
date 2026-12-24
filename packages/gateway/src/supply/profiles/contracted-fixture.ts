// The profile of the local fixture (tests/fixtures/synthetic-supplier, "Contracted mode"). Owner: NOVA.
// No seller and no model is behind it. It does not exist in live mode.
import type { SupplierProfile } from '@muxai/contracts';

export const CONTRACTED_FIXTURE_PROFILES: readonly SupplierProfile[] = [
  {
    id: 'synthetic-contracted-bundle',
    version: 1,
    family: 'other',
    channel: 'SYNTHETIC',
    seller: 'Synthetic supplier (local fixture)',
    product: 'Synthetic prepaid bundle',
    label: { en: 'Synthetic bundle (local test fixture)', fa: 'بستهٔ ساختگی (آزمایشگر محلی)' },
    commercialUse: 'REQUIRES_AGREEMENT',
    commercialModes: ['BUNDLE', 'HYBRID'],
    // The fixture does either, per account; the profile states the case that needs protection.
    overage: 'AUTOMATIC_METERED',
    supplierHardStopAvailable: true,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [
      { id: 'local', label: 'This computer', baseUrls: ['http://127.0.0.1:4500/contracted/v1'] },
    ],
    chatPath: '/chat/completions',
    models: [
      {
        upstreamModel: 'synthetic-bundle-chat',
        suggestedModelId: 'synthetic-chat-small',
        streaming: true,
      },
    ],
    usage: { parser: 'openai_usage', inResponse: true, inStream: true },
    errors: {
      parser: 'openai_error',
      rules: [
        { code: 'invalid_api_key', failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET' },
        {
          code: 'subscription_expired',
          failureClass: 'SUBSCRIPTION_EXPIRED',
          check: 'TERM_EXPIRED',
        },
        {
          code: 'bundle_exhausted',
          failureClass: 'QUOTA_EXHAUSTED',
          check: 'INSUFFICIENT_BALANCE',
        },
        {
          code: 'shared_quota_exhausted',
          failureClass: 'QUOTA_EXHAUSTED',
          check: 'SHARED_QUOTA_EXHAUSTED',
        },
        {
          code: 'rate_limit_exceeded',
          failureClass: 'CAPACITY_UNAVAILABLE',
          check: 'RATE_LIMITED',
        },
        {
          code: 'model_not_found',
          failureClass: 'UNSUPPORTED_MODEL',
          check: 'UNKNOWN_UPSTREAM_RESULT',
        },
      ],
    },
    connectionCheck: {
      method: 'GET',
      path: '/account',
      parser: 'synthetic_account_v1',
      free: true,
    },
    balance: { method: 'GET', path: '/user/balance', parser: 'deepseek_user_balance', free: true },
    quota: { method: 'GET', path: '/account/usage', parser: 'synthetic_quota_v1', free: true },
    identity: { method: 'GET', path: '/account', parser: 'synthetic_account_v1', free: true },
    chargeUnits: ['TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT', 'REQUESTS'],
    reset: { kind: 'NEVER', timezone: null, note: 'A bundle depletes and stays depleted.' },
    keysShareAccountQuota: true,
    requires: ['The local synthetic supplier, started with the demo or by a test.'],
    sources: [],
    notes: ['Synthetic. Proves the software, not any real supplier.'],
  },
];
