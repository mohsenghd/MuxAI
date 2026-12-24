// Supplier profiles: qwen. Owner: SOL (docs/planning/phase3/T01-plan.md).
// Alibaba Cloud Model Studio's pay-as-you-go API, and its two plans that are limited to
// interactive use. No negotiated seller has documented anything, so none has a profile.
import type { ProfileRegion, ProfileSource, SupplierProfile } from '@muxai/contracts';

const read = (url: string, covers: string): ProfileSource => ({
  url,
  covers,
  checkedOn: '2026-12-24',
});
const DOCS = 'https://www.alibabacloud.com/help/en/model-studio';

const region = (id: string, label: string, legacy?: string): ProfileRegion => ({
  id,
  label,
  baseUrls: [
    `https://{WorkspaceId}.${id}.maas.aliyuncs.com/compatible-mode/v1`,
    ...(legacy ? [`https://${legacy}/compatible-mode/v1`] : []),
  ],
});
const model = (name: string) => ({ upstreamModel: name, suggestedModelId: name, streaming: true });

const interactive = {
  version: 1,
  family: 'qwen',
  channel: 'OFFICIAL_API',
  seller: 'Alibaba Cloud',
  commercialUse: 'INTERACTIVE_ONLY',
  commercialModes: [],
  supplierHardStopAvailable: false,
  dialect: 'openai_chat_completions',
  auth: 'AUTHORIZATION_BEARER',
  credentialKinds: ['API_KEY'],
  chatPath: '/chat/completions',
  models: [],
  usage: { parser: 'openai_usage', inResponse: false, inStream: false },
  errors: { parser: 'dashscope_error', rules: [] },
  connectionCheck: null,
  balance: null,
  quota: null,
  identity: null,
  keysShareAccountQuota: true,
  requires: [
    'Cannot be connected. Capacity for a backend needs the pay-as-you-go API or a separate contracted product.',
  ],
} satisfies Partial<SupplierProfile>;

export const QWEN_PROFILES: readonly SupplierProfile[] = [
  {
    id: 'alibaba-model-studio-api',
    version: 1,
    family: 'qwen',
    channel: 'OFFICIAL_API',
    seller: 'Alibaba Cloud',
    product: 'Model Studio API (pay as you go)',
    label: {
      en: 'Alibaba Cloud Model Studio API (pay as you go)',
      fa: 'API مدل استودیوی علی‌بابا کلود (پرداخت به‌ازای مصرف)',
    },
    // The product terms were not read, so resale is not taken as permitted.
    commercialUse: 'REQUIRES_AGREEMENT',
    commercialModes: ['METERED'],
    overage: 'UNKNOWN',
    supplierHardStopAvailable: false,
    dialect: 'openai_chat_completions',
    auth: 'AUTHORIZATION_BEARER',
    credentialKinds: ['API_KEY'],
    regions: [
      region('ap-southeast-1', 'Singapore', 'dashscope-intl.aliyuncs.com'),
      region('us-east-1', 'Virginia'),
      region('ap-northeast-1', 'Tokyo'),
      region('cn-hongkong', 'Hong Kong', 'cn-hongkong.dashscope.aliyuncs.com'),
      region('cn-beijing', 'Beijing', 'dashscope.aliyuncs.com'),
      region('eu-central-1', 'Frankfurt'),
    ],
    chatPath: '/chat/completions',
    models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'].map(model),
    usage: { parser: 'openai_usage', inResponse: true, inStream: true },
    errors: {
      parser: 'dashscope_error',
      rules: [
        { status: 401, failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET_OR_REGION' },
        {
          status: 429,
          code: 'Throttling.RateQuota',
          failureClass: 'CAPACITY_UNAVAILABLE',
          check: 'RATE_LIMITED',
        },
      ],
    },
    connectionCheck: null,
    balance: null,
    quota: null,
    identity: null,
    chargeUnits: ['TOKENS_INPUT', 'TOKENS_OUTPUT', 'TOKENS_TOTAL'],
    reset: null,
    keysShareAccountQuota: true,
    requires: [
      'A written agreement with the seller of this capacity that covers resale.',
      'An API key and the workspace ID, both of the chosen region.',
      'The token prices of that region recorded as planning rates.',
    ],
    refusedKeyPrefixes: [
      {
        prefix: 'sk-sp-',
        product: 'Model Studio Token Plan and Coding Plan',
        source: read(
          `${DOCS}/token-plan-permissions-and-usage`,
          'key prefix sk-sp-, interactive use only',
        ),
      },
    ],
    sources: [
      read(
        `${DOCS}/compatibility-of-openai-with-dashscope`,
        'regional addresses, keys bound to regions, 401',
      ),
      read(
        `${DOCS}/qwen-api-via-openai-chat-completions`,
        'parameters, usage fields, stream usage, Beijing and Frankfurt hosts',
      ),
      read(`${DOCS}/error-code`, 'error codes'),
      read(`${DOCS}/models`, 'model names'),
    ],
    notes: [
      'One page lists the Singapore host for Beijing; another names cn-beijing, which is used here.',
      'Model availability differs by region and is not listed per region on the pages read.',
    ],
  },
  {
    ...interactive,
    id: 'alibaba-token-plan',
    product: 'Model Studio Token Plan',
    label: {
      en: 'Alibaba Token Plan (interactive use only)',
      fa: 'طرح توکن علی‌بابا (فقط استفادهٔ تعاملی)',
    },
    overage: 'HARD_STOP',
    regions: [
      {
        id: 'ap-southeast-1',
        label: 'Singapore',
        baseUrls: [
          'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
          'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic',
        ],
      },
      {
        id: 'cn-beijing',
        label: 'Beijing',
        baseUrls: ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
      },
    ],
    chargeUnits: ['CREDITS'],
    reset: {
      kind: 'SUPPLIER_SCHEDULE',
      timezone: null,
      note: 'Monthly from the subscription date; unused Credits lapse.',
    },
    sources: [
      read(
        `${DOCS}/token-plan-permissions-and-usage`,
        'interactive use only, key prefix, no sharing',
      ),
      read(`${DOCS}/token-plan-usage-quota`, 'Credits, monthly reset, blocked when used up'),
      read(`${DOCS}/more-tools`, 'Singapore addresses'),
      read('https://help.aliyun.com/en/model-studio/cherry-studio', 'Beijing address'),
    ],
    notes: ['Never routed, whatever agreement is on file.'],
  },
  {
    ...interactive,
    id: 'alibaba-coding-plan',
    product: 'Model Studio Coding Plan',
    label: {
      en: 'Alibaba Coding Plan (coding tools only)',
      fa: 'طرح کدنویسی علی‌بابا (فقط ابزارهای کدنویسی)',
    },
    overage: 'UNKNOWN',
    regions: [
      {
        id: 'international',
        label: 'International',
        baseUrls: [
          'https://coding-intl.dashscope.aliyuncs.com/v1',
          'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic',
        ],
      },
    ],
    chargeUnits: ['REQUESTS'],
    reset: {
      kind: 'SUPPLIER_SCHEDULE',
      timezone: null,
      note: 'Limits per 5 hours, per week and per month.',
    },
    sources: [read(`${DOCS}/coding-plan`, 'coding tools only, addresses, limits')],
    notes: ['Never routed, whatever agreement is on file.'],
  },
];
