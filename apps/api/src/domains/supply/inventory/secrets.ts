// Recognizes secrets where none belong: import files, free text and browser sessions pasted as keys.
// A short password in a notes cell cannot be recognized; the import screen has to say so.
const BROWSER_SESSION = [
  /(^|\s)(set-)?cookie\s*:/i,
  /(^|[;\s])[\w.-]*(session|sess|sid|csrf|xsrf)[\w.-]*=[^\s=]/i,
  /^[\w.-]+=[^;]+;\s*[\w.-]+=/,
];
const SECRET_TEXT = [
  ...BROWSER_SESSION,
  /(^|[^\p{L}])(password|passwd|passcode|passphrase|pwd|pass|secret|token|رمز|گذرواژه|پسورد)[^\S\n]*[:=]\s*\S/iu,
  // address:password, as account lists are often traded
  /[^\s@,;|]+@[^\s@,;|]+\.[^\s:,;|]+:\S+/,
  /:\/\/[^\s/@]+:[^\s/@]+@/,
  /\b(bearer|basic)\s+[\w.~+/=-]{12,}/i,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\b(sk|pk|rk|syn|mux|ghp|gho|ghs|xox[abprs]|glpat)[-_][\w-]{16,}/i,
  /\b(AIza[\w-]{20,}|AKIA[A-Z0-9]{12,}|ya29\.[\w-]{16,})/,
];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const looksLikeBrowserSession = (text: string): boolean =>
  BROWSER_SESSION.some((pattern) => pattern.test(text));

export const looksLikeSecret = (text: string): boolean =>
  SECRET_TEXT.some((pattern) => pattern.test(text));

/** Stricter, for files: also any long run of mixed letters and digits that is not a UUID. */
export const looksLikeSecretCell = (text: string): boolean =>
  looksLikeSecret(text) ||
  text
    .split(/[\s|,;]+/)
    .some(
      (word) =>
        /^[\w+/=.~-]{32,}$/.test(word) &&
        /\d/.test(word) &&
        /[a-z]/i.test(word) &&
        !UUID.test(word),
    );

const SECRET_COLUMN =
  /pass(word|wd|code|phrase)|^pass$|pwd|cookie|session|token|secret|credential|(api|access|private|auth)key|bearer|authorization|login|totp|^otp$|recoverycode|رمز|گذرواژه|پسورد|کوکی|توکن/u;

export const isSecretColumn = (name: string): boolean =>
  SECRET_COLUMN.test(name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
