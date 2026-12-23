// Upstreams repeat credentials in the strangest places: an error code, a type, a header. Whatever
// an answer contributes to an error is compared with the credentials of the call first.
import { UpstreamError } from './errors.ts';

/** A shared run of this length is a piece of the credential, not a coincidence. */
const RUN = 8;
const MASK = '[redacted]';

/** The value itself, and the value as part of a Base64 text (three possible alignments). */
function formsOf(secret: string): string[] {
  const encoded = [0, 1, 2].map((offset) =>
    Buffer.from(' '.repeat(offset) + secret)
      .toString('base64url')
      .slice(offset === 0 ? 0 : 4),
  );
  return [secret, ...encoded].map((form) => form.toLowerCase());
}

/** True when `text` contains one of the secrets or a recognisable piece of one, in any case. */
export function carriesSecret(text: string, secrets: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return secrets.some((secret) => {
    if (!secret) return false;
    if (secret.length < RUN)
      return secret.length < 4 ? text === secret : lower.includes(secret.toLowerCase());
    const forms = formsOf(secret);
    for (let at = 0; at + RUN <= lower.length; at += 1) {
      const run = lower.slice(at, at + RUN);
      if (forms.some((form) => form.includes(run))) return true;
    }
    return false;
  });
}

/** The same failure without any piece of the secrets in what operators get to see. */
export function withoutSecrets(error: UpstreamError, secrets: readonly string[]): UpstreamError {
  const detail = error.detail
    ?.split(' ')
    .map((word) => (carriesSecret(word, secrets) ? MASK : word))
    .join(' ');
  const { key, ...signal } = error.quotaSignal ?? {};
  const keyLeaks = key !== undefined && carriesSecret(key, secrets);
  if (detail === error.detail && !keyLeaks) return error;
  return new UpstreamError(error.code, error.message, {
    attemptResult: error.attemptResult,
    reachedProvider: error.reachedProvider,
    failover: error.failover,
    affectsHealth: error.affectsHealth,
    stoppedByUs: error.stoppedByUs,
    ...(detail === undefined ? {} : { detail }),
    ...(error.details.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.details.retryAfterSeconds }),
    ...(error.knownUsage ? { knownUsage: error.knownUsage } : {}),
    ...(error.answeredStatus === null ? {} : { answeredStatus: error.answeredStatus }),
    ...(error.failureClass ? { failureClass: error.failureClass } : {}),
    ...(error.quotaSignal
      ? { quotaSignal: keyLeaks ? (signal as typeof error.quotaSignal) : error.quotaSignal }
      : {}),
  });
}
