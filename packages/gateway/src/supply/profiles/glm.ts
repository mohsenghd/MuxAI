// Supplier profiles: glm. Owner: NOVA (docs/planning/phase3/T01-plan.md).
// Z.ai's API bundle, and the GLM Coding Plan as a product that is never routed. Metered use of the
// general API is the ordinary provider kind `zai`. No negotiated seller of GLM capacity has
// documented anything, so none has a profile.
import type { ProfileErrorRule, ProfileSource, SupplierProfile } from '@muxai/contracts';

const read = (url: string, covers: string): ProfileSource => ({
  url,
  covers,
  checkedOn: '2026-12-24',
});
const DOCS = 'https://docs.z.ai';

const rules = (
  codes: readonly string[],
  failureClass: ProfileErrorRule['failureClass'],
  check: ProfileErrorRule['check'],
): ProfileErrorRule[] => codes.map((code) => ({ code, failureClass, check }));

/**
 * https://docs.z.ai/api-reference/api-code (read 2026-12-24). Codes that blame the request (1210,
 * 1213 to 1215, 1261, 1301) have no rule on purpose: they say nothing about the source. The page
 * does not relate the limit and expiry codes of its plans to an API bundle, so here they conclude
 * nothing about a bundle: no term is taken as ended and no quota as used up.
 */
export const ZAI_ERRORS: SupplierProfile['errors'] = {
  parser: 'zai_error',
  rules: [
    ...rules(['1000', '1001', '1003', '1005'], 'AUTHENTICATION', 'INVALID_SECRET'),
    // Answered with 429: no balance or no package, which waiting does not cure.
    ...rules(['1113'], 'QUOTA_EXHAUSTED', 'INSUFFICIENT_BALANCE'),
    ...rules(['1211', '1212'], 'UNSUPPORTED_MODEL', 'UNKNOWN_UPSTREAM_RESULT'),
    ...rules(['1220', '1313', '1315'], 'POLICY_RESTRICTION', 'PRODUCT_NOT_PERMITTED'),
    ...rules(['1221', '1222'], 'INVALID_CONFIGURATION', 'UNKNOWN_UPSTREAM_RESULT'),
    ...rules(['1302'], 'CAPACITY_UNAVAILABLE', 'RATE_LIMITED'),
    // The model is overloaded for everyone; nothing of this account is used up.
    ...rules(['1305'], 'TEMPORARY_UPSTREAM', 'RATE_LIMITED'),
    ...rules(
      [
        ...['1308', '1309', '1310', '1311', '1314'],
        ...['1316', '1317', '1318', '1319', '1320', '1321'],
      ],
      'CAPACITY_UNAVAILABLE',
      'UNKNOWN_UPSTREAM_RESULT',
    ),
  ],
};

const MODELS = [
  'glm-5.4',
  'glm-5.3-flashx',
  'glm-5.3-flash',
  'glm-5.3-flashx-legal',
  'glm-5.3',
  'glm-5.2',
  'glm-5.1',
  'glm-5',
  'glm-4.7',
  'glm-4.6',
];

export const GLM_PROFILES: readonly SupplierProfile[] = [
  {
    id: 'zai-api-bundle',
    version: 1,
    family: 'glm',
    channel: 'OFFICIAL_API',
    seller: 'Z.ai',
    product: 'Z.ai API usage bundle',
    label: { en: 'Z.ai API bundle (GLM)', fa: 'بستهٔ مصرف API شرکت Z.ai (GLM)' },
    // The terms allow use inside an application, but sub-licensing only with written consent.
    commercialUse: 'REQUIRES_AGREEMENT',
    commercialModes: ['BUNDLE', 'HYBRID'],
    overage: 'AUTOMATIC_METERED',
    supplierHardStopAvailable: false,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [
      { id: 'international', label: 'api.z.ai', baseUrls: ['https://api.z.ai/api/paas/v4'] },
    ],
    chatPath: '/chat/completions',
    models: MODELS.map((name) => ({
      upstreamModel: name,
      suggestedModelId: name,
      streaming: true,
      notes: 'A bundle is bought for one model: map only the model of the contracted bundle.',
    })),
    usage: { parser: 'openai_usage', inResponse: true, inStream: true },
    errors: ZAI_ERRORS,
    connectionCheck: null,
    balance: null,
    quota: null,
    identity: null,
    chargeUnits: ['TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT', 'REQUESTS'],
    reset: null,
    keysShareAccountQuota: true,
    requires: [
      'A written agreement or consent of Z.ai that covers serving the customers of this platform.',
      'A Standard API Key of the account that holds the bundle; a Coding Plan key is a different product.',
      'The order: model, unit, amount, price and validity of the bundle. Z.ai documents none of them publicly.',
      'The pay-as-you-go prices of the model, with an authorization and a cap for the overflow.',
    ],
    sources: [
      read(
        `${DOCS}/api-reference/introduction`,
        'base address, bearer key, bundle first and then pay as you go',
      ),
      read(`${DOCS}/api-reference/llm/chat-completion`, 'path, models, parameters, finish reasons'),
      read(`${DOCS}/api-reference/api-code`, 'error codes'),
      read(`${DOCS}/guides/capabilities/streaming`, 'usage in the last chunk'),
      read(`${DOCS}/guides/capabilities/cache`, 'cached part of the prompt'),
      read(
        `${DOCS}/devpack/notice/api-key-management`,
        'standard keys use the balance or bundles of the account',
      ),
    ],
    notes: [
      'When the bundle is used up the calls go on and are charged to the account at pay-as-you-go prices. No page read names a way to switch that off.',
      'No balance, usage or bundle call is documented: what is left is known from our own count only.',
      'The unit of a bundle is not documented. The units offered here are what the answers let MuxAI count; the order decides.',
      'The validity of a bundle is not documented; enter it from the order.',
    ],
  },
  {
    id: 'zai-coding-plan',
    version: 1,
    family: 'glm',
    channel: 'OFFICIAL_API',
    seller: 'Z.ai',
    product: 'GLM Coding Plan',
    label: {
      en: 'GLM Coding Plan (supported coding tools only)',
      fa: 'طرح کدنویسی GLM (فقط ابزارهای کدنویسی پشتیبانی‌شده)',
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
        id: 'international',
        label: 'api.z.ai',
        baseUrls: ['https://api.z.ai/api/coding/paas/v4', 'https://api.z.ai/api/anthropic'],
      },
    ],
    chatPath: '/chat/completions',
    models: [],
    usage: { parser: 'openai_usage', inResponse: false, inStream: false },
    errors: { parser: 'zai_error', rules: [] },
    connectionCheck: null,
    balance: null,
    quota: null,
    identity: null,
    chargeUnits: [],
    reset: {
      kind: 'SUPPLIER_SCHEDULE',
      timezone: null,
      note: 'A quota per 5 hours and one per week.',
    },
    keysShareAccountQuota: true,
    requires: [
      'Cannot be connected. Capacity for a backend needs the general API, its bundle or a separate contracted product.',
    ],
    sources: [
      read(
        `${DOCS}/devpack/usage-policy`,
        'officially supported tools only, no sharing, no resale',
      ),
      read(`${DOCS}/devpack/faq`, 'addresses, 5-hour and weekly quota'),
      read(`${DOCS}/devpack/tool/others`, 'address of the plan'),
    ],
    notes: ['Never routed, whatever agreement is on file.'],
  },
];
