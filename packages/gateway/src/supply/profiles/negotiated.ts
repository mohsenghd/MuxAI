import type { SupplierProfile } from '@muxai/contracts';
import { KIMI_PROFILES } from './kimi.ts';
import { QWEN_PROFILES } from './qwen.ts';

// A protocol template. Only the approved agreement identifies the seller and the exact
// origin. Model IDs are the operator's explicit mappings. Never infer supplier endpoints.
export const NEGOTIATED_CHAT: SupplierProfile = {
  id: 'contracted-chat-v1',
  version: 1,
  family: 'other',
  channel: 'NEGOTIATED_CAPACITY',
  seller: 'Supplier on the approved agreement',
  product: 'Contracted chat capacity · /v1/chat/completions',
  label: {
    en: 'Contracted supplier · OpenAI-compatible chat',
    fa: 'تأمین‌کنندهٔ قراردادی · گفت‌وگوی سازگار با OpenAI',
  },
  commercialUse: 'REQUIRES_AGREEMENT',
  commercialModes: ['FIXED', 'BUNDLE', 'HYBRID'],
  overage: 'UNKNOWN',
  supplierHardStopAvailable: false,
  dialect: 'openai_chat_completions',
  auth: 'AUTHORIZATION_BEARER',
  credentialKinds: ['API_KEY'],
  regions: [],
  chatPath: '/v1/chat/completions',
  models: [],
  usage: { parser: 'openai_usage', inResponse: true, inStream: true },
  errors: {
    parser: 'openai_error',
    rules: [
      { code: 'invalid_api_key', failureClass: 'AUTHENTICATION', check: 'INVALID_SECRET' },
      {
        code: 'model_not_found',
        failureClass: 'UNSUPPORTED_MODEL',
        check: 'UNKNOWN_UPSTREAM_RESULT',
      },
      {
        code: 'insufficient_quota',
        failureClass: 'QUOTA_EXHAUSTED',
        check: 'INSUFFICIENT_BALANCE',
      },
    ],
  },
  connectionCheck: null,
  balance: null,
  quota: null,
  identity: null,
  chargeUnits: ['TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT', 'REQUESTS'],
  reset: null,
  keysShareAccountQuota: true,
  refusedKeyPrefixes: [...KIMI_PROFILES, ...QWEN_PROFILES].flatMap(
    (p) => p.refusedKeyPrefixes ?? [],
  ),
  requires: [
    'Approved seller and product, exact HTTPS origin, API distribution and sharing rights.',
    'Bearer API key, POST /v1/chat/completions, OpenAI usage including the last stream chunk.',
    'Enter contracted model IDs, scope, reset schedule and prices. Confirm a supplier stop or cap hybrid spend.',
  ],
  sources: [],
  notes: [
    'Independent suppliers only. No automatic balance, quota or free credential check. Verify the invoice separately.',
  ],
};
