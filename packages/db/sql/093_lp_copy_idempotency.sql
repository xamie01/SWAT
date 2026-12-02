-- 093_lp_copy_idempotency.sql
--
-- Durable per-user idempotency keys for state-changing LP routes
-- (uq (user_id, idempotency_key)) with forced tenant RLS.
-- Transactional DDL owned by swat_migrator / migration runner (no BEGIN/COMMIT/CONCURRENTLY).

CREATE TABLE IF NOT EXISTS public.lp_idempotency_keys (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL,
  route_key        TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  response_status  INTEGER,
  response_body    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at       TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  CONSTRAINT uq_lp_idempotency_user_key UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_lp_idempotency_keys_expires
  ON public.lp_idempotency_keys (expires_at);

ALTER TABLE public.lp_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lp_idempotency_keys FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'swat_app') THEN
    DROP POLICY IF EXISTS lp_idempotency_tenant_093 ON public.lp_idempotency_keys;
    CREATE POLICY lp_idempotency_tenant_093 ON public.lp_idempotency_keys TO swat_app
      USING (user_id = public.current_app_user_id())
      WITH CHECK (user_id = public.current_app_user_id());
    REVOKE ALL ON public.lp_idempotency_keys FROM PUBLIC;
    GRANT SELECT, INSERT, UPDATE ON public.lp_idempotency_keys TO swat_app;
  END IF;
END $$;
