import { isUserEmailVerified } from '@swat/shared';
import { query } from './client.js';
import { generateToken, hashPassword, hashToken } from './credentials.js';

export { isUserEmailVerified };

export interface CanonicalIdentityMatch {
  readonly userId: string;
  readonly rawEmail: string;
  readonly canonicalEmail: string;
  readonly emailVerifiedAt: Date | null;
}

export interface EmailVerificationIssueResult {
  readonly token: string;
  readonly expiresAt: Date;
}

export interface PasswordResetIssueResult {
  readonly eligible: boolean;
  readonly userId: string | null;
  readonly email: string | null;
  readonly token: string | null;
  readonly expiresAt: Date | null;
}

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export async function findUserByCanonicalEmail(
  canonicalOrRawEmail: string
): Promise<CanonicalIdentityMatch | null> {
  const rows = await query<{
    user_id: string;
    raw_email: string;
    canonical_email: string;
    email_verified_at: Date | null;
  }>(
    `SELECT user_id, raw_email, canonical_email, email_verified_at
       FROM public.swat_identity_find_by_canonical($1::text)`,
    [canonicalOrRawEmail]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    rawEmail: row.raw_email,
    canonicalEmail: row.canonical_email,
    emailVerifiedAt: row.email_verified_at ? new Date(row.email_verified_at) : null
  };
}

export async function getEmailVerificationTimestamp(userId: string): Promise<Date | null> {
  const rows = await query<{ email_verified_at: Date | null }>(
    `SELECT public.swat_identity_get_verification_status($1::uuid) AS email_verified_at`,
    [userId]
  );
  const val = rows[0]?.email_verified_at;
  return val ? new Date(val) : null;
}

export async function issueEmailVerificationToken(input: {
  userId: string;
  rawEmail: string;
  canonicalEmail: string;
}): Promise<EmailVerificationIssueResult> {
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);
  await query(
    `SELECT public.swat_identity_register_verification($1::uuid, $2::text, $3::text, $4::bytea, $5::timestamptz)`,
    [input.userId, input.rawEmail, input.canonicalEmail, tokenHash, expiresAt]
  );
  return { token, expiresAt };
}

export async function verifyEmailWithToken(
  token: string
): Promise<{ readonly verified: boolean; readonly userId: string | null }> {
  if (!token || token.length < 16 || token.length > 256) {
    return { verified: false, userId: null };
  }
  const rows = await query<{ verified: boolean; user_id: string | null }>(
    `SELECT verified, user_id FROM public.swat_identity_verify_email($1::bytea)`,
    [hashToken(token)]
  );
  const row = rows[0];
  return {
    verified: row?.verified === true,
    userId: row?.user_id ?? null
  };
}

export async function issuePasswordResetToken(input: {
  canonicalOrRawEmail: string;
  ip?: string | null;
}): Promise<PasswordResetIssueResult> {
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  const rows = await query<{ eligible: boolean; user_id: string | null; email: string | null }>(
    `SELECT eligible, user_id, email
       FROM public.swat_identity_issue_password_reset($1::text, $2::bytea, $3::timestamptz, $4::inet)`,
    [input.canonicalOrRawEmail, tokenHash, expiresAt, input.ip ?? null]
  );
  const row = rows[0];
  if (!row?.eligible || !row.user_id || !row.email) {
    return { eligible: false, userId: null, email: null, token: null, expiresAt: null };
  }
  return {
    eligible: true,
    userId: row.user_id,
    email: row.email,
    token,
    expiresAt
  };
}

export async function resetPasswordWithToken(input: {
  token: string;
  newPassword: string;
  ip?: string | null;
}): Promise<{ readonly succeeded: boolean; readonly userId: string | null }> {
  if (!input.token || input.token.length < 16 || input.token.length > 256) {
    return { succeeded: false, userId: null };
  }
  if (typeof input.newPassword !== 'string' || input.newPassword.length < 12 || input.newPassword.length > 200) {
    throw new Error('Invalid password length');
  }
  const encodedHash = await hashPassword(input.newPassword);
  const rows = await query<{ succeeded: boolean; user_id: string | null }>(
    `SELECT succeeded, user_id
       FROM public.swat_identity_consume_password_reset($1::bytea, $2::text, $3::inet)`,
    [hashToken(input.token), encodedHash, input.ip ?? null]
  );
  const row = rows[0];
  return {
    succeeded: row?.succeeded === true,
    userId: row?.user_id ?? null
  };
}
