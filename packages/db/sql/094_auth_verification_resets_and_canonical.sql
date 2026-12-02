-- 094_auth_verification_resets_and_canonical.sql
--
-- Phase 3 security hardening:
--   * Canonical email deduplication ledger (blocks Gmail dot / +tag duplicates)
--   * Expiring SHA-256 hashed email-verification tokens & password-reset tokens
--   * Non-locking verification/reset SQL entrypoints owned by swat_migrator
--
-- Leaves all 087-pinned auth tables (users, user_sessions, user_auth_wallets,
-- auth_wallet_proofs, audit_log), their incoming FK closures, and swat_auth_* untouched.
-- Transactional DDL owned by swat_migrator / migration runner (no BEGIN/COMMIT/CONCURRENTLY).

CREATE TABLE IF NOT EXISTS public.user_email_canonicals (
  user_id                  UUID PRIMARY KEY,
  raw_email                TEXT NOT NULL,
  canonical_email          TEXT NOT NULL,
  email_verified_at        TIMESTAMPTZ,
  verification_token_hash  BYTEA,
  verification_expires_at  TIMESTAMPTZ,
  verification_sent_at     TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_email_canonicals_canonical UNIQUE (canonical_email)
);

CREATE INDEX IF NOT EXISTS idx_user_email_canonicals_token_hash
  ON public.user_email_canonicals (verification_token_hash)
  WHERE verification_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_email_canonicals_raw_lower
  ON public.user_email_canonicals (lower(raw_email));

CREATE TABLE IF NOT EXISTS public.user_password_resets (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL,
  token_hash   BYTEA NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  consumed_at  TIMESTAMPTZ,
  requested_ip INET,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_password_resets_token_hash UNIQUE (token_hash)
);

CREATE INDEX IF NOT EXISTS idx_user_password_resets_user_active
  ON public.user_password_resets (user_id, expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE public.user_email_canonicals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_email_canonicals FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_password_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_password_resets FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_email_canonicals, public.user_password_resets FROM PUBLIC;

-- Allow table owner / SECURITY DEFINER runtime owner (swat_migrator) to maintain
-- identity verification & password reset companion tables under FORCE RLS.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'swat_migrator') THEN
    DROP POLICY IF EXISTS user_email_canonicals_owner_094 ON public.user_email_canonicals;
    CREATE POLICY user_email_canonicals_owner_094 ON public.user_email_canonicals
      FOR ALL TO swat_migrator USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS user_password_resets_owner_094 ON public.user_password_resets;
    CREATE POLICY user_password_resets_owner_094 ON public.user_password_resets
      FOR ALL TO swat_migrator USING (true) WITH CHECK (true);
  END IF;
END $$;

-- Idempotent non-locking backfill of existing users' canonical emails.
INSERT INTO public.user_email_canonicals (
  user_id, raw_email, canonical_email, email_verified_at
)
SELECT
  u.id,
  lower(trim(u.email::text)),
  CASE
    WHEN split_part(lower(trim(u.email::text)), '@', 2) IN ('gmail.com', 'googlemail.com') THEN
      replace(split_part(split_part(lower(trim(u.email::text)), '@', 1), '+', 1), '.', '') || '@gmail.com'
    ELSE
      lower(trim(u.email::text))
  END,
  u.email_verified_at
FROM public.users u
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.swat_identity_find_by_canonical(p_canonical text)
RETURNS TABLE (
  user_id uuid,
  raw_email text,
  canonical_email text,
  email_verified_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
  SELECT
    c.user_id,
    c.raw_email,
    c.canonical_email,
    c.email_verified_at
  FROM public.user_email_canonicals c
  WHERE c.canonical_email = lower(p_canonical)
     OR lower(c.raw_email) = lower(p_canonical)
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.swat_identity_register_verification(
  p_user_id uuid,
  p_raw_email text,
  p_canonical_email text,
  p_token_hash bytea,
  p_expires_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RAISE EXCEPTION 'invalid verification token digest length';
  END IF;
  INSERT INTO public.user_email_canonicals (
    user_id,
    raw_email,
    canonical_email,
    verification_token_hash,
    verification_expires_at,
    verification_sent_at,
    updated_at
  )
  VALUES (
    p_user_id,
    lower(p_raw_email),
    lower(p_canonical_email),
    p_token_hash,
    p_expires_at,
    pg_catalog.clock_timestamp(),
    pg_catalog.clock_timestamp()
  )
  ON CONFLICT (user_id) DO UPDATE
    SET raw_email = EXCLUDED.raw_email,
        canonical_email = EXCLUDED.canonical_email,
        verification_token_hash = CASE
          WHEN public.user_email_canonicals.email_verified_at IS NULL THEN EXCLUDED.verification_token_hash
          ELSE NULL
        END,
        verification_expires_at = CASE
          WHEN public.user_email_canonicals.email_verified_at IS NULL THEN EXCLUDED.verification_expires_at
          ELSE NULL
        END,
        verification_sent_at = CASE
          WHEN public.user_email_canonicals.email_verified_at IS NULL THEN pg_catalog.clock_timestamp()
          ELSE public.user_email_canonicals.verification_sent_at
        END,
        updated_at = pg_catalog.clock_timestamp();
END;
$$;

CREATE OR REPLACE FUNCTION public.swat_identity_get_verification_status(p_user_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_verified timestamptz;
  v_prev_uid text;
BEGIN
  SELECT c.email_verified_at
    INTO v_verified
    FROM public.user_email_canonicals c
   WHERE c.user_id = p_user_id;

  IF v_verified IS NOT NULL THEN
    RETURN v_verified;
  END IF;

  v_prev_uid := pg_catalog.current_setting('app.current_user_id', true);
  PERFORM pg_catalog.set_config('app.current_user_id', p_user_id::text, true);
  SELECT u.email_verified_at
    INTO v_verified
    FROM public.users u
   WHERE u.id = p_user_id;
  PERFORM pg_catalog.set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);

  RETURN v_verified;
END;
$$;

CREATE OR REPLACE FUNCTION public.swat_identity_verify_email(p_token_hash bytea)
RETURNS TABLE (verified boolean, user_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_uid uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_prev_uid text;
BEGIN
  IF pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RETURN QUERY SELECT false, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.user_email_canonicals c
     SET email_verified_at = COALESCE(c.email_verified_at, v_now),
         verification_token_hash = NULL,
         verification_expires_at = NULL,
         updated_at = v_now
   WHERE c.verification_token_hash = p_token_hash
     AND (c.verification_expires_at IS NULL OR c.verification_expires_at > v_now)
  RETURNING c.user_id INTO v_uid;

  IF v_uid IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid;
    RETURN;
  END IF;

  v_prev_uid := pg_catalog.current_setting('app.current_user_id', true);
  PERFORM pg_catalog.set_config('app.current_user_id', v_uid::text, true);
  UPDATE public.users u
     SET email_verified_at = COALESCE(u.email_verified_at, v_now),
         updated_at = v_now
   WHERE u.id = v_uid;
  PERFORM pg_catalog.set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);

  INSERT INTO public.audit_log (actor_type, actor_id, event)
  VALUES ('user', v_uid, 'auth.email_verified');

  RETURN QUERY SELECT true, v_uid;
END;
$$;

CREATE OR REPLACE FUNCTION public.swat_identity_issue_password_reset(
  p_canonical_or_raw text,
  p_token_hash bytea,
  p_expires_at timestamptz,
  p_ip inet
)
RETURNS TABLE (eligible boolean, user_id uuid, email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_uid uuid;
  v_email text;
  v_verified_at timestamptz;
  v_active boolean := false;
  v_prev_uid text;
BEGIN
  IF pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RAISE EXCEPTION 'invalid reset token digest length';
  END IF;

  SELECT c.user_id, c.raw_email, c.email_verified_at
    INTO v_uid, v_email, v_verified_at
    FROM public.user_email_canonicals c
   WHERE c.canonical_email = lower(p_canonical_or_raw)
      OR lower(c.raw_email) = lower(p_canonical_or_raw)
   LIMIT 1;

  IF v_uid IS NULL OR v_verified_at IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  v_prev_uid := pg_catalog.current_setting('app.current_user_id', true);
  PERFORM pg_catalog.set_config('app.current_user_id', v_uid::text, true);
  SELECT (u.status = 'active')
    INTO v_active
    FROM public.users u
   WHERE u.id = v_uid;
  PERFORM pg_catalog.set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);

  IF NOT COALESCE(v_active, false) THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  UPDATE public.user_password_resets
     SET consumed_at = pg_catalog.clock_timestamp()
   WHERE public.user_password_resets.user_id = v_uid
     AND consumed_at IS NULL;

  INSERT INTO public.user_password_resets (user_id, token_hash, expires_at, requested_ip)
  VALUES (v_uid, p_token_hash, p_expires_at, p_ip);

  INSERT INTO public.audit_log (actor_type, actor_id, event, ip)
  VALUES ('user', v_uid, 'auth.password_reset_requested', p_ip);

  RETURN QUERY SELECT true, v_uid, v_email;
END;
$$;

CREATE OR REPLACE FUNCTION public.swat_identity_consume_password_reset(
  p_token_hash bytea,
  p_new_password_hash text,
  p_ip inet
)
RETURNS TABLE (succeeded boolean, user_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_uid uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_verified_at timestamptz;
  v_prev_uid text;
BEGIN
  IF pg_catalog.octet_length(p_token_hash) <> 32
     OR p_new_password_hash IS NULL
     OR p_new_password_hash NOT LIKE '$argon2id$%'
     OR length(p_new_password_hash) > 1024 THEN
    RETURN QUERY SELECT false, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.user_password_resets r
     SET consumed_at = v_now
   WHERE r.token_hash = p_token_hash
     AND r.consumed_at IS NULL
     AND r.expires_at > v_now
  RETURNING r.user_id INTO v_uid;

  IF v_uid IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid;
    RETURN;
  END IF;

  SELECT c.email_verified_at
    INTO v_verified_at
    FROM public.user_email_canonicals c
   WHERE c.user_id = v_uid;

  v_prev_uid := pg_catalog.current_setting('app.current_user_id', true);
  PERFORM pg_catalog.set_config('app.current_user_id', v_uid::text, true);

  PERFORM 1
    FROM public.users u
   WHERE u.id = v_uid
     AND u.status = 'active'
   FOR UPDATE OF u;

  IF NOT FOUND OR v_verified_at IS NULL THEN
    PERFORM pg_catalog.set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);
    RETURN QUERY SELECT false, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.users u
     SET password_hash = p_new_password_hash,
         updated_at = v_now
   WHERE u.id = v_uid;

  UPDATE public.user_sessions s
     SET revoked_at = v_now
   WHERE s.user_id = v_uid
     AND s.revoked_at IS NULL;

  PERFORM pg_catalog.set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);

  INSERT INTO public.audit_log (actor_type, actor_id, event, ip)
  VALUES ('user', v_uid, 'auth.password_reset_completed', p_ip);

  RETURN QUERY SELECT true, v_uid;
END;
$$;

REVOKE ALL ON FUNCTION
  public.swat_identity_find_by_canonical(text),
  public.swat_identity_register_verification(uuid, text, text, bytea, timestamptz),
  public.swat_identity_get_verification_status(uuid),
  public.swat_identity_verify_email(bytea),
  public.swat_identity_issue_password_reset(text, bytea, timestamptz, inet),
  public.swat_identity_consume_password_reset(bytea, text, inet)
FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'swat_app') THEN
    DROP POLICY IF EXISTS user_email_canonicals_tenant_094 ON public.user_email_canonicals;
    CREATE POLICY user_email_canonicals_tenant_094 ON public.user_email_canonicals TO swat_app
      USING (user_id = public.current_app_user_id())
      WITH CHECK (user_id = public.current_app_user_id());
    GRANT SELECT (user_id, canonical_email, email_verified_at, verification_sent_at)
      ON public.user_email_canonicals TO swat_app;

    GRANT EXECUTE ON FUNCTION
      public.swat_identity_find_by_canonical(text),
      public.swat_identity_register_verification(uuid, text, text, bytea, timestamptz),
      public.swat_identity_get_verification_status(uuid),
      public.swat_identity_verify_email(bytea),
      public.swat_identity_issue_password_reset(text, bytea, timestamptz, inet),
      public.swat_identity_consume_password_reset(bytea, text, inet)
    TO swat_app;
  END IF;
END $$;
