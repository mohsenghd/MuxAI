// Recognizes keys, logins and browser sessions in text that people type. Ordinary words, plan names,
// invoice, payment and bank references and MuxAI's own IDs are no secrets. A short password without
// a label cannot be recognized, and the hash of a crypto payment cannot be told from a key.
const BROWSER_SESSION = [
  /(^|\s)(set-)?cookie\s*:/i,
  /(^|[;\s])[\w.-]*(session|sess|sid|csrf|xsrf)[\w.-]*=[^\s=]{6}/i,
  /^[\w.-]+=[^;]+;\s*[\w.-]+=/,
];
const SHAPES = [
  // Labels that only ever stand before a secret: any value counts.
  /(^|[^\p{L}])(password|passwd|passcode|passphrase|pwd|pass|secret|رمز|گذرواژه|پسورد)[^\S\n]*[:=]\s*\S/iu,
  /\bauthorization\s*[:=]\s*(\w+\s+)?[\w.~+/=-]{12}/i,
  // address:password, as account lists are often traded
  /[^\s@,;|]+@[^\s@,;|]+\.[^\s:,;|]+:\S+/,
  /:\/\/[^\s/@]+:[^\s/@]+@/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\b(sk-ant|ghp|gho|ghs|ghu|github_pat|xox[abeprs]|glpat)[-_][\w-]{16}/,
  /\b(AIza[\w-]{20}|(AKIA|ASIA)[A-Z0-9]{12}|ya29\.[\w-]{16})/,
  // Short prefixes are words as well: letters and digits have to be mixed behind them.
  /\b(sk|pk|rk|syn|mux)[-_](?=[\w-]*\d)(?=[\w-]*[a-z])([\w-]*[-_])?[A-Za-z0-9]{12}/,
];
/** Words that also stand before ordinary text: the value has to look like one. */
const LABELLED =
  /(?:\b(?:bearer|basic)\s+|(?:^|[^\p{L}])(?:token|key|توکن|کلید)[^\S\n]*[:=]\s*)([\w.~+/=-]{8,})/giu;
const BASIC = /\bbasic\s+([\w+/-]{8,}={0,2})/gi;

/** A UUID also behind a prefix: `model_<uuid>`. */
const OWN_IDS =
  /(?<![A-Za-z0-9])[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![A-Za-z0-9])|\bc[a-z0-9]{24}\b|\b(req|msg|resp|chatcmpl)[-_][\w-]+/g;
const RUN = /[\w+/=.~-]{20,}/g;

export const looksLikeBrowserSession = (text: string): boolean =>
  BROWSER_SESSION.some((pattern) => pattern.test(text));

/** A value that a program made and that may be random by design (an ID, an idempotency key). */
export const identifierLooksLikeSecret = (text: string): boolean =>
  looksLikeBrowserSession(text) ||
  SHAPES.some((pattern) => pattern.test(text)) ||
  [...text.matchAll(LABELLED)].some(([, value = '']) => changes(value) >= 3) ||
  [...text.matchAll(BASIC)].some(([, value = '']) => isLogin(value));

export const looksLikeSecret = (text: string): boolean =>
  identifierLooksLikeSecret(text) ||
  (text.replaceAll(OWN_IDS, ' ').match(RUN) ?? []).some(isRandom);

/** Long, and mixed as no words, number or reference are. */
function isRandom(run: string): boolean {
  const signs = run.replaceAll(/[^A-Za-z0-9]/g, '');
  const { length } = signs;
  if (/[0-9a-f]{32}/i.test(run) && /\d/.test(run) && /[a-f]/i.test(run)) return true;
  // Capitals are few in words and all in codes.
  const capitals = signs.replaceAll(/[^A-Z]/g, '').length / length;
  if (length >= 32 && capitals > 0.2 && capitals < 0.8 && /[a-z]/.test(run)) return true;
  // A long key with few capitals still changes more often than a long name does.
  return /\d.*\d/.test(run) && length >= 20 && changes(run) >= length / (length >= 32 ? 5 : 4);
}

/** Between letter and digit, and from lower to upper case; a capital that starts a word is none. */
function changes(run: string): number {
  return run.match(/(?<=\d)[A-Za-z]|(?<=[A-Za-z])\d|(?<=[a-z])[A-Z]/g)?.length ?? 0;
}

/** `Basic` is followed by user:password in base64. */
function isLogin(value: string): boolean {
  return /^[\x20-\x7e]+:[\x20-\x7e]+$/.test(Buffer.from(value, 'base64').toString('latin1'));
}
