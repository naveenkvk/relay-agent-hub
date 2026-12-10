/**
 * Secret scanner (Phase 7, W-4.3): inbound agent content — task titles
 * and instructions, result summaries, owner questions/approvals, KB
 * proposals — is scanned for things that look like credentials before
 * Relay stores them. A hit rejects the whole call: the error names the
 * field and the kind of secret, never the secret itself, and the hub
 * audit-logs the event and notifies the owner.
 *
 * Tuning rules (the false positives that matter in Relay traffic):
 *  - Bare hex digests are not secrets: approval payloads carry
 *    `body_sha256=<64 hex>`, task/approval/proposal ids are
 *    `tsk_`/`apr_`/`kbp_` + hex, and discussing a hash is ordinary work.
 *  - Assignment patterns (`password = …`, `api_key: …`) ignore
 *    placeholders: `<...>`, `{{...}}`, `$ENV_VAR`, `process.env.…`,
 *    `your-…`, `example`, `redacted`, `xxx`, `***`, `changeme`, and
 *    pure hex digests.
 *  - Card numbers must pass Luhn and carry a known card prefix, so
 *    order numbers, dates and phone numbers do not trip it.
 *  - Prose like "the password is required" / "password is invalid"
 *    does not trip the password-in-prose pattern: the value must look
 *    like a credential (contains a digit or symbol, or is long).
 */

export type SecretKind =
  | "private_key"
  | "aws_access_key"
  | "github_token"
  | "api_key"
  | "slack_token"
  | "google_api_key"
  | "jwt"
  | "bearer_token"
  | "url_password"
  | "password"
  | "card_number";

export interface SecretHit {
  field: string;
  kind: SecretKind;
}

const KIND_LABEL: Record<SecretKind, string> = {
  private_key: "a private key block",
  aws_access_key: "an AWS access key id",
  github_token: "a GitHub token",
  api_key: "an API key",
  slack_token: "a Slack token",
  google_api_key: "a Google API key",
  jwt: "a JWT / session token",
  bearer_token: "a bearer token",
  url_password: "a password embedded in a URL",
  password: "a password",
  card_number: "a payment card number",
};

export function secretKindLabel(kind: SecretKind): string {
  return KIND_LABEL[kind];
}

function isPlaceholder(value: string): boolean {
  const v = value.trim().replace(/^["']|["']$/g, "");
  if (v.length < 6) return true;
  if (/^<[^>]*>$/.test(v) || /^\{\{[^}]*\}\}$/.test(v) || /^\$\{?[A-Z_][A-Z0-9_]*\}?$/.test(v)) return true;
  if (/^(process\.env\.|env\.|os\.environ)/.test(v)) return true;
  if (/^(your[-_]|example|redacted|placeholder|changeme|change-me|none|null|undefined|true|false)/i.test(v)) return true;
  if (/^[x*•.]+$/i.test(v)) return true;
  // A bare hex digest (sha256/sha1/md5) is a hash, not a credential.
  if (/^[0-9a-f]{32,64}$/i.test(v)) return true;
  // Relay's own ids.
  if (/^(tsk|apr|kbp|kbd)_[0-9a-f]+$/i.test(v)) return true;
  return false;
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
  // 13–19 digits, optionally grouped by single spaces or dashes.
  const re = /\b(?:\d[ -]?){12,18}\d\b/g;
  for (const m of text.matchAll(re)) {
    const digits = m[0].replace(/[ -]/g, "");
    if (digits.length < 13 || digits.length > 19) continue;
    if (/^(\d)\1+$/.test(digits)) continue;
    // Known card prefixes only: Visa 4, Mastercard 51–55 / 2221–2720,
    // Amex 34/37, Discover 6, Diners 30/36/38, JCB 35.
    const prefixOk =
      /^4/.test(digits) ||
      /^5[1-5]/.test(digits) ||
      /^2[2-7]/.test(digits) ||
      /^3[47]/.test(digits) ||
      /^6/.test(digits) ||
      /^3(?:0[0-5]|[68])/.test(digits) ||
      /^35/.test(digits);
    if (prefixOk && luhnOk(digits)) return true;
  }
  return false;
}

const PATTERNS: { kind: SecretKind; re: RegExp }[] = [
  { kind: "private_key", re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/ },
  { kind: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  // Anthropic / OpenAI-style keys. The length floor keeps "sk-" prose out.
  { kind: "api_key", re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/ },
  { kind: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { kind: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}\b/ },
  // https://user:password@host — but not https://user@host.
  { kind: "url_password", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]{3,}@/i },
];

/**
 * Assignment-style secrets: `password = …`, `api_key: "…"`,
 * `client_secret=…`. The value is captured and placeholder-filtered, so
 * discussing configuration ("set OWNER_PASSWORD to a long random value")
 * and hash bindings (`body_sha256=…` — the key does not match) stay clean.
 */
const ASSIGNMENT_RE =
  /\b(password|passwd|pwd|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|private[_-]?key|secret)\b\s*[:=]\s*["']?([^\s"']{6,})/gi;

/** "the password is X" in prose, where X actually looks like a credential. */
const PASSWORD_PROSE_RE = /\bpassword\s+(?:is|:)\s+["']?([^\s"']{6,})/gi;
const PROSE_STOPWORDS = new Set([
  "required", "invalid", "incorrect", "wrong", "missing", "expired",
  "reset", "changed", "unknown", "empty", "blank", "optional", "stored",
  "hashed", "encrypted", "protected", "managed", "rotated", "different",
]);

function looksLikeCredential(value: string): boolean {
  const v = value.replace(/[.,;:!?)]+$/, "");
  if (PROSE_STOPWORDS.has(v.toLowerCase())) return false;
  if (isPlaceholder(v)) return false;
  // A dictionary-ish word alone is prose; credentials carry digits,
  // symbols, mixed case runs, or real length.
  return /\d/.test(v) || /[^A-Za-z0-9]/.test(v) || v.length >= 14;
}

/** Scan one text; returns the kind of the first hit, or null when clean. */
export function scanText(text: string): SecretKind | null {
  if (!text) return null;
  for (const { kind, re } of PATTERNS) {
    if (re.test(text)) return kind;
  }
  for (const m of text.matchAll(ASSIGNMENT_RE)) {
    if (!isPlaceholder(m[2])) {
      return /password|passwd|pwd/i.test(m[1]) ? "password" : "api_key";
    }
  }
  for (const m of text.matchAll(PASSWORD_PROSE_RE)) {
    if (looksLikeCredential(m[1])) return "password";
  }
  if (hasCardNumber(text)) return "card_number";
  return null;
}

/**
 * Scan named fields in order; returns the first hit with its field name.
 * Null/undefined/empty fields are skipped.
 */
export function scanFields(fields: { field: string; value: string | null | undefined }[]): SecretHit | null {
  for (const { field, value } of fields) {
    if (!value) continue;
    const kind = scanText(value);
    if (kind) return { field, kind };
  }
  return null;
}
