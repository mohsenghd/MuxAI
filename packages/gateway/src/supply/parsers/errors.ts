// What a seller's own error answer means. A parser only extracts the machine-readable codes; the
// profile's rules say what they stand for. The seller's text is never read, kept or passed on.
import type {
  ErrorParserId,
  ProfileErrorRule,
  QuotaSignal,
  SupplyFailureClass,
} from '@muxai/contracts';
import { isRecord } from '../../adapters/http.ts';
import type { ErrorAnswer } from '../../adapters/http.ts';
import { UpstreamError } from '../../errors.ts';
import { classifyByStatus } from '../supply-adapter.ts';

/** Z.ai documents its codes as strings on one page and as integers on another. */
function codeOf(value: unknown): string[] {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(text) ? [text] : [];
}

type Field = [holder: 'error' | 'top', name: 'code' | 'type'];
/** Where each protocol documents its codes, the most precise first. */
const FIELDS: Record<ErrorParserId, readonly Field[]> = {
  openai_error: [
    ['error', 'code'],
    ['error', 'type'],
  ],
  // https://docs.z.ai/api-reference/api-code ({ error: { code } }) and
  // https://docs.z.ai/api-reference/llm/chat-completion ({ code }).
  zai_error: [
    ['error', 'code'],
    ['top', 'code'],
  ],
  // The compatible mode answers like OpenAI, the gateway in front of it with a bare code.
  dashscope_error: [
    ['error', 'code'],
    ['top', 'code'],
    ['error', 'type'],
  ],
  moonshot_error: [
    ['error', 'type'],
    ['error', 'code'],
  ],
};

export function errorCodes(parser: ErrorParserId, body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const holders = { top: parsed, error: isRecord(parsed.error) ? parsed.error : {} };
  return FIELDS[parser].flatMap(([holder, name]) => codeOf(holders[holder][name]));
}

/** First match wins. A rule without a status or a code does not look at it. */
export function ruleFor(
  rules: readonly ProfileErrorRule[],
  status: number | null,
  codes: readonly string[],
): ProfileErrorRule | null {
  return (
    rules.find(
      (rule) =>
        (rule.status !== undefined || rule.code !== undefined) &&
        (rule.status === undefined || rule.status === status) &&
        (rule.code === undefined || codes.includes(rule.code)),
    ) ?? null
  );
}

const SHORTAGE: readonly SupplyFailureClass[] = ['CAPACITY_UNAVAILABLE', 'QUOTA_EXHAUSTED'];

/**
 * Without a rule the HTTP status decides, as before. With one, the refusal is about this source
 * and not about the customer's request, whatever the status was, so another source may be tried.
 */
export function applyErrorRules(
  { parser, rules }: { parser: ErrorParserId; rules: readonly ProfileErrorRule[] },
  answer: ErrorAnswer,
  error: UpstreamError,
  quotaSignal: QuotaSignal | null = null,
): UpstreamError {
  const codes = errorCodes(parser, answer.body);
  const rule = ruleFor(rules, answer.status, codes);
  if (!rule && codes.length === 0 && !quotaSignal) return error;
  const limited = error.attemptResult === 'rate_limited';
  const detail = [
    answer.status === null ? 'error inside stream' : `HTTP ${answer.status}`,
    ...codes.slice(0, 1),
  ].join(' ');
  return new UpstreamError(rule ? 'upstream_error' : error.code, messageOf(error, rule), {
    // Without money or a valid term a pause does not help: only a real shortage is a rate limit.
    attemptResult:
      rule && limited && !SHORTAGE.includes(rule.failureClass) ? 'error' : error.attemptResult,
    reachedProvider: error.reachedProvider,
    failover: rule ? true : error.failover,
    affectsHealth: rule ? true : error.affectsHealth,
    stoppedByUs: error.stoppedByUs,
    detail,
    failureClass: rule?.failureClass ?? classifyByStatus(error),
    ...(answer.status === null ? {} : { answeredStatus: answer.status }),
    ...(error.details.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.details.retryAfterSeconds }),
    ...(quotaSignal ? { quotaSignal } : {}),
  });
}

const messageOf = (error: UpstreamError, rule: ProfileErrorRule | null): string =>
  rule && error.code !== 'upstream_error' ? 'The model provider returned an error.' : error.message;
