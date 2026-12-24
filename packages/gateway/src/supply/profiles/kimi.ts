// Supplier profiles: kimi. Owner: SOL (docs/planning/phase3/T01-plan.md).
// The Kimi Platform API, and Kimi Code as a product that is never routed. No negotiated seller has
// documented anything, so none has a profile.
import type { ProfileSource, SupplierProfile } from '@muxai/contracts';

const read = (url: string, covers: string): ProfileSource => ({
  url,
  covers,
  checkedOn: '2026-12-24',
});
const DOCS = 'https://platform.kimi.ai/docs';
const CODE_DOCS = 'https://www.kimi.com/code/docs/en';

const model = (name: string) => ({ upstreamModel: name, suggestedModelId: name, streaming: true });

/** Also read on the metered provider path (`supply/metered.ts`). */
export const MOONSHOT_ERRORS: SupplierProfile['errors'] = {
  parser: 'moonshot_error',
  rules: [
    // Keys of platform.kimi.com are refused here with the same 401.
    { status: 401, failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET_OR_REGION' },
    {
      status: 429,
      code: 'exceeded_current_quota_error',
      failureClass: 'QUOTA_EXHAUSTED',
      check: 'INSUFFICIENT_BALANCE',
    },
    {
      status: 429,
      code: 'rate_limit_reached_error',
      failureClass: 'CAPACITY_UNAVAILABLE',
      check: 'RATE_LIMITED',
    },
    {
      status: 429,
      code: 'engine_overloaded_error',
      failureClass: 'TEMPORARY_UPSTREAM',
      check: 'UNKNOWN_UPSTREAM_RESULT',
    },
  ],
};

export const KIMI_PROFILES: readonly SupplierProfile[] = [
  {
    id: 'moonshot-api',
    version: 1,
    family: 'kimi',
    channel: 'OFFICIAL_API',
    seller: 'Moonshot AI',
    product: 'Kimi Platform API (platform.kimi.ai, pay as you go)',
    label: { en: 'Kimi Platform API (pay as you go)', fa: 'API پلتفرم کیمی (پرداخت به‌ازای مصرف)' },
    // Terms 3.2(6) and 3.4(9): no sub-licensing and no transfer of keys without authorization.
    commercialUse: 'REQUIRES_AGREEMENT',
    commercialModes: ['METERED'],
    overage: 'HARD_STOP',
    supplierHardStopAvailable: false,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [
      { id: 'international', label: 'platform.kimi.ai', baseUrls: ['https://api.moonshot.ai/v1'] },
    ],
    chatPath: '/chat/completions',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k3.2-flash'].map(model),
    usage: { parser: 'openai_usage', inResponse: true, inStream: true },
    errors: MOONSHOT_ERRORS,
    // An account query that the price list does not charge for (D-P3-15).
    connectionCheck: {
      method: 'GET',
      path: '/users/me/balance',
      parser: 'moonshot_users_me_balance',
      free: true,
    },
    balance: {
      method: 'GET',
      path: '/users/me/balance',
      parser: 'moonshot_users_me_balance',
      free: true,
    },
    quota: null,
    identity: null,
    chargeUnits: ['TOKENS_INPUT', 'TOKENS_OUTPUT', 'TOKENS_TOTAL'],
    reset: null,
    keysShareAccountQuota: true,
    requires: [
      'A written authorization of Moonshot AI, or of the contracted seller, that covers resale.',
      'An API key created on platform.kimi.ai (a key of platform.kimi.com does not work here).',
      'The token prices recorded as planning rates.',
    ],
    refusedKeyPrefixes: [
      {
        prefix: 'sk-kimi-',
        product: 'Kimi Code',
        source: read(`${CODE_DOCS}/third-party-tools/hermes.html`, 'key prefix sk-kimi-'),
      },
    ],
    sources: [
      read(
        `${DOCS}/pricing/chat.md`,
        'price list: model inference is billed, file APIs are free for now; the balance query is not priced',
      ),
      read(`${DOCS}/api/balance`, 'balance call, its fields, USD, separate platforms'),
      read(`${DOCS}/api/chat.md`, 'base address, parameters, stream usage, cache fields'),
      read(`${DOCS}/api/errors.md`, 'status and error types'),
      read(`${DOCS}/api/models-overview.md`, 'model names and fixed parameters'),
      read(`${DOCS}/agreement/modeluse.md`, 'sub-licensing and key transfer terms'),
    ],
    notes: [
      'The balance call is treated as free: it is documented and the price list does not charge for it. No page calls it free.',
      'A balance is not a quota: nothing here bounds or resets the usage.',
      'The platform for mainland China (api.moonshot.cn) is not offered: the currency of its balance was not confirmed.',
    ],
  },
  {
    id: 'kimi-code',
    version: 1,
    family: 'kimi',
    channel: 'OFFICIAL_API',
    seller: 'Moonshot AI',
    product: 'Kimi Code (membership)',
    label: {
      en: 'Kimi Code (personal interactive use only)',
      fa: 'کیمی کد (فقط استفادهٔ تعاملی شخصی)',
    },
    commercialUse: 'INTERACTIVE_ONLY',
    commercialModes: [],
    overage: 'UNKNOWN',
    supplierHardStopAvailable: false,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [
      {
        id: 'china',
        label: 'api.kimi.com',
        baseUrls: ['https://api.kimi.com/coding/v1', 'https://api.kimi.com/coding'],
      },
      {
        id: 'overseas',
        label: 'api.kimi.ai',
        baseUrls: ['https://api.kimi.ai/coding/v1', 'https://api.kimi.ai/coding'],
      },
    ],
    chatPath: '/chat/completions',
    models: [],
    usage: { parser: 'openai_usage', inResponse: false, inStream: false },
    errors: { parser: 'openai_error', rules: [] },
    connectionCheck: null,
    balance: null,
    quota: null,
    identity: null,
    chargeUnits: [],
    reset: null,
    keysShareAccountQuota: true,
    requires: [
      'Cannot be connected. Capacity for a backend needs the Kimi Platform or a separate contracted product.',
    ],
    sources: [
      read(
        'https://www.kimi.com/en/help/kimi-code/community-guidelines',
        'interactive use only, no resale, no automation',
      ),
      read(`${CODE_DOCS}/`, 'base addresses'),
      read(`${CODE_DOCS}/third-party-tools/hermes.html`, 'key prefix sk-kimi-'),
    ],
    notes: ['Never routed, whatever agreement is on file.'],
  },
];
