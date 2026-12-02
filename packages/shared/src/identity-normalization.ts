export interface NormalizedEmail {
  /** Trimmed lowercase ASCII form stored on account record (e.g. `user+tag@gmail.com`). */
  readonly normalized: string;
  /** Canonical deduplication key (e.g. Gmail/Googlemail dots and `+tag` folded). */
  readonly canonical: string;
}

export class InvalidIdentityEmailError extends Error {
  readonly code = 'INVALID_EMAIL_CHARACTERS';
  constructor(message = 'Email contains unsupported, non-ASCII, or confusable characters') {
    super(message);
    this.name = 'InvalidIdentityEmailError';
  }
}

// Reject ASCII controls, DEL, non-ASCII (Cyrillic/Greek homoglyphs, BiDi controls), and whitespace inside email parts.
const ASCII_SAFE_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const ASCII_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// BiDi override/isolate controls, directional marks, zero-width characters, and C0/C1 controls.
const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Validates and canonicalizes an email address:
 * - Rejects non-ASCII homoglyphs (e.g. Cyrillic `о` vs ASCII `o`) and control chars.
 * - Normalizes domain casing and `googlemail.com` -> `gmail.com`.
 * - Folds Gmail dot variants (`a.b@gmail.com`) and `+tag` aliases (`a+tag@gmail.com`)
 *   into a single canonical address to block duplicate-account abuse.
 */
export function canonicalizeEmail(rawEmail: string): NormalizedEmail {
  if (typeof rawEmail !== 'string') {
    throw new InvalidIdentityEmailError('Email must be a string');
  }
  const trimmed = rawEmail.trim();
  if (trimmed.length < 3 || trimmed.length > 254) {
    throw new InvalidIdentityEmailError('Email length out of bounds');
  }
  // Enforce strict ASCII before lowercasing so Unicode homoglyphs never pass silently.
  if (!/^[\x21-\x7E]+$/.test(trimmed)) {
    throw new InvalidIdentityEmailError();
  }

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@') || atIndex === trimmed.length - 1) {
    throw new InvalidIdentityEmailError('Invalid email syntax');
  }

  const localLower = trimmed.slice(0, atIndex).toLowerCase();
  const domainLower = trimmed.slice(atIndex + 1).toLowerCase();
  if (localLower.length > 64 || localLower.startsWith('.') || localLower.endsWith('.') || localLower.includes('..')) {
    throw new InvalidIdentityEmailError('Invalid email local-part');
  }
  if (!ASCII_SAFE_LOCAL_RE.test(localLower) || !ASCII_DOMAIN_RE.test(domainLower)) {
    throw new InvalidIdentityEmailError();
  }

  const normalized = `${localLower}@${domainLower}`;
  let canonDomain = domainLower;
  let canonLocal = localLower;
  if (canonDomain === 'googlemail.com') {
    canonDomain = 'gmail.com';
  }
  if (canonDomain === 'gmail.com') {
    const plusIndex = canonLocal.indexOf('+');
    if (plusIndex >= 0) {
      canonLocal = canonLocal.slice(0, plusIndex);
    }
    canonLocal = canonLocal.replace(/\./g, '');
    if (!canonLocal) {
      throw new InvalidIdentityEmailError('Invalid canonical Gmail local-part');
    }
  }

  return {
    normalized,
    canonical: `${canonLocal}@${canonDomain}`
  };
}

/**
 * Sanitizes a user display name by NFKC-normalizing, stripping BiDi overrides,
 * zero-width characters, and control characters, collapsing whitespace, and capping at 64 chars.
 */
export function sanitizeDisplayName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFKC')
    .replace(UNSAFE_DISPLAY_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 64);
}

/**
 * Pure fail-closed check verifying `emailVerifiedAt` is a valid Date or ISO timestamp.
 */
export function isUserEmailVerified(
  user: { readonly emailVerifiedAt?: Date | string | null } | null | undefined
): boolean {
  if (!user || user.emailVerifiedAt === null || user.emailVerifiedAt === undefined) {
    return false;
  }
  if (user.emailVerifiedAt instanceof Date) {
    return Number.isFinite(user.emailVerifiedAt.getTime());
  }
  if (typeof user.emailVerifiedAt === 'string') {
    return Number.isFinite(Date.parse(user.emailVerifiedAt));
  }
  return false;
}
