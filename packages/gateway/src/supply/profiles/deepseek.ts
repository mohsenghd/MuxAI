// Supplier profiles: deepseek. Owner: SOL (docs/planning/phase3/T01-plan.md).
// Only DeepSeek's own pay-as-you-go API. No interactive or subscription product of DeepSeek was
// found, and no negotiated seller has documented anything, so neither has a profile.
import type { ProfileSource, SupplierProfile } from '@muxai/contracts';

const read = (url: string, covers: string): ProfileSource => ({
  url,
  covers,
  checkedOn: '2026-12-24',
});
const DOCS = 'https://api-docs.deepseek.com';

export const DEEPSEEK_PROFILES: readonly SupplierProfile[] = [
  {
    id: 'deepseek-api',
    version: 1,
    family: 'deepseek',
    channel: 'OFFICIAL_API',
    seller: 'DeepSeek',
    product: 'DeepSeek API (pay as you go)',
    label: { en: 'DeepSeek API (pay as you go)', fa: 'API دیپ‌سیک (پرداخت به‌ازای مصرف)' },
    // The platform terms could not be opened from here, so resale is not taken as permitted.
    commercialUse: 'REQUIRES_AGREEMENT',
    commercialModes: ['METERED'],
    overage: 'HARD_STOP',
    supplierHardStopAvailable: false,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [{ id: 'global', label: 'api.deepseek.com', baseUrls: ['https://api.deepseek.com'] }],
    chatPath: '/chat/completions',
    models: [
      { upstreamModel: 'deepseek-flash', suggestedModelId: 'deepseek-flash', streaming: true },
      { upstreamModel: 'deepseek-v4-pro', suggestedModelId: 'deepseek-v4-pro', streaming: true },
    ],
    usage: { parser: 'deepseek_usage', inResponse: true, inStream: true },
    errors: {
      parser: 'openai_error',
      rules: [
        { status: 401, failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET' },
        { status: 402, failureClass: 'QUOTA_EXHAUSTED', check: 'INSUFFICIENT_BALANCE' },
        { status: 429, failureClass: 'CAPACITY_UNAVAILABLE', check: 'RATE_LIMITED' },
      ],
    },
    // An account query that the price list does not charge for (D-P3-15).
    connectionCheck: {
      method: 'GET',
      path: '/user/balance',
      parser: 'deepseek_user_balance',
      free: true,
    },
    balance: { method: 'GET', path: '/user/balance', parser: 'deepseek_user_balance', free: true },
    quota: null,
    identity: null,
    chargeUnits: ['TOKENS_INPUT', 'TOKENS_OUTPUT', 'TOKENS_TOTAL'],
    reset: null,
    keysShareAccountQuota: true,
    requires: [
      'A written agreement with the seller of this capacity that covers resale.',
      'An API key of the DeepSeek platform account whose balance pays for the usage.',
      'The price per token category (cache hit, cache miss, output; peak and off-peak) recorded as planning rates.',
    ],
    sources: [
      read(`${DOCS}/`, 'base address, bearer key, model names'),
      read(`${DOCS}/api/get-user-balance/`, 'balance call and its fields'),
      read(`${DOCS}/quick_start/pricing/`, 'models, cache hit and miss prices, peak hours'),
      read(`${DOCS}/api/create-chat-completion`, 'parameters, usage fields, stream usage'),
      read(`${DOCS}/quick_start/error_codes`, '401, 402, 429'),
      read(
        `${DOCS}/quick_start/pricing/`,
        'price list: model tokens, search, fetch, file parsing and speech are priced; the balance query is not',
      ),
    ],
    notes: [
      'The balance call is treated as free: it is documented and the price list does not charge for it. No page calls it free.',
      'A balance is not a quota: nothing here bounds or resets the usage.',
      'deepseek-v4-flash is a retired legacy name that is still accepted and billed as deepseek-flash.',
      'Prices differ between peak and off-peak hours (UTC 01:00-04:00 and 06:00-10:00 on working days are peak).',
      'That keys of one account share one balance is assumed, so that a second key never adds capacity.',
    ],
  },
];
