-- =============================================================================
-- CHATLUSTORA — PHASE 1: ADMIN GOVERNANCE, SAFETY TABLES & ATOMIC AUDIT REPAIR
-- Migration: 20261203000001_phase1_admin_governance_and_members.sql
--
-- Purpose:
--   1. Safely extend public.user_role with 'super_user' (non-destructive).
--   2. Add missing Phase 6 + Phase 1 governance columns on public.profiles
--      (account_status, deleted_at, deactivation metadata, privacy/age columns)
--      without altering existing rows or overriding user calling/safety defaults.
--   3. Define missing RLS helper functions public.is_admin() and
--      public.is_moderator() with SECURITY DEFINER and SET search_path = ''.
--   4. Create/reconcile public.user_restrictions, public.moderation_appeals,
--      public.age_assurance_records, and public.reports extensions safely.
--   5. Create public.moderation_audit_logs BEFORE its indexes, enable RLS,
--      enforce append-only immutability, and create governance indexes.
--   6. Create durable public.moderator_assignments table with least-privilege RLS.
--   7. Define/attach public.protect_profile_role() securely (inspecting pg_trigger
--      before creating, protecting role, account_status, deleted_at, and
--      deactivation columns against non-admin/non-service_role modification).
--   8. Provision atomic service_role-only governance RPCs pairing sensitive
--      state/role mutations with immutable moderation_audit_logs writes.
--
-- Execution: DO NOT auto-apply in CI/agent. Review and apply manually via
--            Supabase SQL Editor or `supabase db push` in Staging -> Production.
-- =============================================================================

-- Ensure required UUID / crypto extension exists (idempotent)
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- -----------------------------------------------------------------------------
-- 1. EXTEND public.user_role ENUM SAFELY (Outside explicit transaction block)
-- -----------------------------------------------------------------------------
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'super_user';

-- -----------------------------------------------------------------------------
-- 2. ADDITIVE GOVERNANCE & COMPATIBILITY COLUMNS ON public.profiles
--    Never overwrites existing rows, calling defaults, or safety preferences.
-- -----------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.profiles
  ADD COLUMN IF NOT EXISTS online_visibility VARCHAR(32) NOT NULL DEFAULT 'online',
  ADD COLUMN IF NOT EXISTS allow_discoverability BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS allow_direct_messages VARCHAR(32) NOT NULL DEFAULT 'everyone',
  ADD COLUMN IF NOT EXISTS interests TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS age_verification_status VARCHAR(32) NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS age_verification_method VARCHAR(32) DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS verified_adult_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS account_status VARCHAR(24) NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deactivated_by VARCHAR(64),
  ADD COLUMN IF NOT EXISTS deactivation_reason TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'profiles'
          AND c.conname = 'chk_profiles_account_status'
    ) THEN
        ALTER TABLE public.profiles
          ADD CONSTRAINT chk_profiles_account_status
          CHECK (account_status IN ('active', 'deactivated', 'banned'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profiles_account_status
  ON public.profiles(account_status);

CREATE INDEX IF NOT EXISTS idx_profiles_deleted_at
  ON public.profiles(deleted_at);

CREATE INDEX IF NOT EXISTS idx_profiles_role
  ON public.profiles(role);

-- -----------------------------------------------------------------------------
-- 3. LEAST-PRIVILEGE RLS HELPER FUNCTIONS (SECURITY DEFINER, SET search_path = '')
--    Note: 'super_user' is intentionally NOT granted admin/moderator privileges.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = auth.uid()
          AND p.role = 'admin'::public.user_role
          AND p.deleted_at IS NULL
          AND COALESCE(p.account_status, 'active') = 'active'
    );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_moderator()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = auth.uid()
          AND p.role IN ('moderator'::public.user_role, 'admin'::public.user_role)
          AND p.deleted_at IS NULL
          AND COALESCE(p.account_status, 'active') = 'active'
    );
$$;

REVOKE ALL ON FUNCTION public.is_moderator() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_moderator() TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. RECONCILE SAFETY & MODERATION TABLES (IF ABSENT IN LIVE ENVIRONMENTS)
-- -----------------------------------------------------------------------------

-- 4a. public.age_assurance_records
CREATE TABLE IF NOT EXISTS public.age_assurance_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    status VARCHAR(32) NOT NULL DEFAULT 'unverified',
    method VARCHAR(32) NOT NULL DEFAULT 'none',
    verified_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    provider_reference_id VARCHAR(128),
    provider_proof_hash VARCHAR(128),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_user_age_assurance UNIQUE (user_id)
);

CREATE INDEX IF NOT EXISTS idx_age_assurance_user ON public.age_assurance_records(user_id);
CREATE INDEX IF NOT EXISTS idx_age_assurance_status ON public.age_assurance_records(status);

ALTER TABLE public.age_assurance_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.age_assurance_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.age_assurance_records TO authenticated;
GRANT ALL ON TABLE public.age_assurance_records TO service_role;

DROP POLICY IF EXISTS "Users can view their own age assurance record" ON public.age_assurance_records;
CREATE POLICY "Users can view their own age assurance record"
  ON public.age_assurance_records
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR public.is_moderator());

-- 4b. public.user_restrictions
CREATE TABLE IF NOT EXISTS public.user_restrictions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    restriction_type VARCHAR(32) NOT NULL,
    scope VARCHAR(32) NOT NULL DEFAULT 'all',
    reason TEXT NOT NULL,
    imposed_by VARCHAR(64) NOT NULL DEFAULT 'Moderation Team',
    imposed_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    lifted_at TIMESTAMPTZ,
    lifted_by VARCHAR(64),
    lift_reason TEXT
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'user_restrictions'
          AND c.conname = 'chk_user_restrictions_type'
    ) THEN
        ALTER TABLE public.user_restrictions
          ADD CONSTRAINT chk_user_restrictions_type
          CHECK (restriction_type IN ('warning', 'muted', 'suspended_24h', 'suspended_7d', 'suspended_30d', 'banned_permanent'));
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'user_restrictions'
          AND c.conname = 'chk_user_restrictions_scope'
    ) THEN
        ALTER TABLE public.user_restrictions
          ADD CONSTRAINT chk_user_restrictions_scope
          CHECK (scope IN ('all', 'rooms', 'direct_messages', 'matching', 'calls'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_restrictions_user ON public.user_restrictions(user_id, active);
CREATE INDEX IF NOT EXISTS idx_user_restrictions_active ON public.user_restrictions(active, expires_at);

ALTER TABLE public.user_restrictions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_restrictions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_restrictions TO authenticated;
GRANT ALL ON TABLE public.user_restrictions TO service_role;

-- Replace permissive direct-write client policy with strict read-only owner/staff visibility;
-- all sanction insertions and lifts occur server-side via service_role / atomic RPCs.
DROP POLICY IF EXISTS "Moderators can manage user restrictions" ON public.user_restrictions;
DROP POLICY IF EXISTS "Users can read restrictions imposed on them" ON public.user_restrictions;
CREATE POLICY "Users can read restrictions imposed on them"
  ON public.user_restrictions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR public.is_moderator());

-- 4c. public.moderation_appeals
CREATE TABLE IF NOT EXISTS public.moderation_appeals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    restriction_id UUID REFERENCES public.user_restrictions(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    statement TEXT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    reviewed_by VARCHAR(64),
    review_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_moderation_appeals_status ON public.moderation_appeals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moderation_appeals_user ON public.moderation_appeals(user_id);

ALTER TABLE public.moderation_appeals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.moderation_appeals FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.moderation_appeals TO authenticated;
GRANT ALL ON TABLE public.moderation_appeals TO service_role;

DROP POLICY IF EXISTS "Users can create and view their own appeals" ON public.moderation_appeals;
CREATE POLICY "Users can create and view their own appeals"
  ON public.moderation_appeals
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR public.is_moderator());

DROP POLICY IF EXISTS "Users can submit an appeal for their active restriction" ON public.moderation_appeals;
CREATE POLICY "Users can submit an appeal for their active restriction"
  ON public.moderation_appeals
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Moderators can review appeals" ON public.moderation_appeals;
CREATE POLICY "Moderators can review appeals"
  ON public.moderation_appeals
  FOR UPDATE
  TO authenticated
  USING (public.is_moderator())
  WITH CHECK (public.is_moderator());

-- 4d. public.reports table creation and additive columns
CREATE TABLE IF NOT EXISTS public.reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reporter_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    reporter_guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE SET NULL,
    reported_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    reported_room_id UUID REFERENCES public.chat_rooms(id) ON DELETE SET NULL,
    reported_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
    reported_target_text VARCHAR(100),
    category VARCHAR(32) NOT NULL,
    details TEXT NOT NULL,
    evidence_snapshot JSONB,
    status VARCHAR(20) NOT NULL DEFAULT 'received',
    resolved_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    target_type VARCHAR(32) NOT NULL DEFAULT 'user',
    action_taken VARCHAR(64) NOT NULL DEFAULT 'none',
    moderator_notes TEXT,
    reviewer VARCHAR(64),
    reporter_ip_hash VARCHAR(64)
);

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS target_type VARCHAR(32) NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS action_taken VARCHAR(64) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS moderator_notes TEXT,
  ADD COLUMN IF NOT EXISTS reviewer VARCHAR(64),
  ADD COLUMN IF NOT EXISTS reporter_ip_hash VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_reports_status ON public.reports(status);
CREATE INDEX IF NOT EXISTS idx_reports_category ON public.reports(category);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON public.reports(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_reported_user ON public.reports(reported_user_id);

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.reports FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.reports TO authenticated;
GRANT ALL ON TABLE public.reports TO service_role;

DROP POLICY IF EXISTS "Users can create reports and view their own reports" ON public.reports;
CREATE POLICY "Users can create reports and view their own reports"
  ON public.reports
  FOR SELECT
  TO authenticated
  USING (auth.uid() = reporter_user_id OR public.is_moderator());

DROP POLICY IF EXISTS "Authenticated users can submit reports" ON public.reports;
CREATE POLICY "Authenticated users can submit reports"
  ON public.reports
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = reporter_user_id OR reporter_user_id IS NULL);

DROP POLICY IF EXISTS "Moderators can update reports" ON public.reports;
CREATE POLICY "Moderators can update reports"
  ON public.reports
  FOR UPDATE
  TO authenticated
  USING (public.is_moderator())
  WITH CHECK (public.is_moderator());

-- -----------------------------------------------------------------------------
-- 5. IMMUTABLE MODERATION AUDIT LOGS (Table created BEFORE indexes)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.moderation_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id VARCHAR(64) NOT NULL,
    actor_nickname VARCHAR(64) NOT NULL,
    actor_role VARCHAR(32) NOT NULL,
    action VARCHAR(64) NOT NULL,
    target_type VARCHAR(32) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_mod_audit_created
  ON public.moderation_audit_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mod_audit_actor
  ON public.moderation_audit_logs(actor_id);

CREATE INDEX IF NOT EXISTS idx_mod_audit_target_created
  ON public.moderation_audit_logs(target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mod_audit_action_created
  ON public.moderation_audit_logs(action, created_at DESC);

ALTER TABLE public.moderation_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.moderation_audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.moderation_audit_logs TO authenticated;
GRANT SELECT, INSERT ON TABLE public.moderation_audit_logs TO service_role;

DROP POLICY IF EXISTS "Staff can view moderation audit logs" ON public.moderation_audit_logs;
DROP POLICY IF EXISTS "Admins can view moderation audit logs" ON public.moderation_audit_logs;
CREATE POLICY "Admins can view moderation audit logs"
  ON public.moderation_audit_logs
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- Database-level append-only guarantee for moderation_audit_logs
CREATE OR REPLACE FUNCTION public.prevent_moderation_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'Forbidden: public.moderation_audit_logs is append-only and immutable.';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_moderation_audit_mutation() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'moderation_audit_logs'
          AND NOT t.tgisinternal
          AND t.tgname = 'trg_prevent_moderation_audit_mutation'
    ) THEN
        CREATE TRIGGER trg_prevent_moderation_audit_mutation
            BEFORE UPDATE OR DELETE ON public.moderation_audit_logs
            FOR EACH ROW
            EXECUTE FUNCTION public.prevent_moderation_audit_mutation();
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 6. DURABLE MODERATOR ASSIGNMENTS TABLE
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.moderator_assignments (
    id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    username VARCHAR(64) NOT NULL,
    room_id VARCHAR(128) NOT NULL DEFAULT 'all',
    gender_focus VARCHAR(16) NOT NULL DEFAULT 'other' CHECK (gender_focus IN ('male', 'female', 'other')),
    status VARCHAR(24) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    assigned_by VARCHAR(64) NOT NULL DEFAULT 'Admin',
    suspended_by VARCHAR(64),
    suspend_reason TEXT,
    suspended_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_moderator_user_room UNIQUE (user_id, room_id)
);

CREATE INDEX IF NOT EXISTS idx_moderator_assignments_user
  ON public.moderator_assignments(user_id, status);

CREATE INDEX IF NOT EXISTS idx_moderator_assignments_room
  ON public.moderator_assignments(room_id, status);

ALTER TABLE public.moderator_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.moderator_assignments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.moderator_assignments TO authenticated;
GRANT ALL ON TABLE public.moderator_assignments TO service_role;

DROP POLICY IF EXISTS "Admins can view moderator assignments" ON public.moderator_assignments;
CREATE POLICY "Admins can view moderator assignments"
  ON public.moderator_assignments
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- -----------------------------------------------------------------------------
-- 7. PROFILE ROLE & ACCOUNT STATUS PROTECTION TRIGGER
--    Protects role, account_status, deleted_at, deactivated_at, deactivated_by,
--    and deactivation_reason from non-admin/non-service_role modification while
--    preserving ordinary profile updates and avoiding blind trigger dropping.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_profile_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_jwt_role TEXT;
    v_auth_role TEXT;
    v_is_trusted_backend BOOLEAN;
BEGIN
    v_jwt_role := COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '');
    v_auth_role := COALESCE(auth.role(), '');
    v_is_trusted_backend := (
        v_auth_role = 'service_role'
        OR v_jwt_role = 'service_role'
        OR pg_catalog.session_user IN ('postgres', 'supabase_admin')
    );

    IF (
        OLD.role IS DISTINCT FROM NEW.role
        OR OLD.account_status IS DISTINCT FROM NEW.account_status
        OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
        OR OLD.deactivated_at IS DISTINCT FROM NEW.deactivated_at
        OR OLD.deactivated_by IS DISTINCT FROM NEW.deactivated_by
        OR OLD.deactivation_reason IS DISTINCT FROM NEW.deactivation_reason
    ) THEN
        IF NOT v_is_trusted_backend AND NOT public.is_admin() THEN
            RAISE EXCEPTION 'Unauthorized: Insufficient privileges to modify access role or account status.';
        END IF;

        -- Only trusted backend/service_role or SQL operator may assign or alter 'admin'
        IF (OLD.role = 'admin'::public.user_role OR NEW.role = 'admin'::public.user_role)
           AND NOT v_is_trusted_backend THEN
            RAISE EXCEPTION 'Forbidden: Administrator role changes require trusted server execution.';
        END IF;
    END IF;

    NEW.updated_at := pg_catalog.timezone('utc'::text, pg_catalog.now());
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_profile_role() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protect_profile_role() TO service_role;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'profiles'
          AND NOT t.tgisinternal
          AND t.tgname = 'trg_protect_profile_role'
    ) THEN
        CREATE TRIGGER trg_protect_profile_role
            BEFORE UPDATE ON public.profiles
            FOR EACH ROW
            EXECUTE FUNCTION public.protect_profile_role();
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 8. ATOMIC TRANSACTIONAL GOVERNANCE RPCs (service_role ONLY)
--    Each function commits profile/assignment/restriction updates and its
--    immutable moderation_audit_logs entry inside a single ACID transaction.
-- -----------------------------------------------------------------------------

-- 8.1 Soft-deactivate member + audit
CREATE OR REPLACE FUNCTION public.admin_deactivate_member_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 400, 'error', 'A deactivation reason is required.');
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Member not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Existing Administrator accounts are protected from deactivation or ban.');
    END IF;

    UPDATE public.profiles
    SET deleted_at = v_now,
        account_status = 'deactivated',
        deactivated_at = v_now,
        deactivated_by = p_actor_id,
        deactivation_reason = p_reason,
        updated_at = v_now
    WHERE id = p_user_id;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'deactivate_member', 'user', p_user_id::text,
        jsonb_build_object('reason', p_reason, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'status', 'deactivated', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_deactivate_member_atomic(UUID, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_deactivate_member_atomic(UUID, VARCHAR, TEXT) TO service_role;

-- 8.2 Restore soft-deactivated member + audit
CREATE OR REPLACE FUNCTION public.admin_restore_member_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_reason TEXT DEFAULT 'Restored by Admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Restored by Admin');
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Member not found.');
    END IF;

    UPDATE public.profiles
    SET deleted_at = NULL,
        account_status = 'active',
        deactivated_at = NULL,
        deactivated_by = NULL,
        deactivation_reason = NULL,
        updated_at = v_now
    WHERE id = p_user_id;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'restore_member', 'user', p_user_id::text,
        jsonb_build_object('reason', v_reason, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'status', 'active', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_restore_member_atomic(UUID, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_restore_member_atomic(UUID, VARCHAR, TEXT) TO service_role;

-- 8.3 Ban / suspend member + profile account_status + audit
CREATE OR REPLACE FUNCTION public.admin_ban_member_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_restriction_type VARCHAR,
    p_scope VARCHAR,
    p_reason TEXT,
    p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_restr public.user_restrictions%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Member not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Existing Administrator accounts are protected from deactivation or ban.');
    END IF;

    INSERT INTO public.user_restrictions (
        user_id, restriction_type, scope, reason, imposed_by, imposed_at, expires_at, active
    ) VALUES (
        p_user_id, p_restriction_type, COALESCE(NULLIF(p_scope, ''), 'all'), p_reason, p_actor_id, v_now, p_expires_at, TRUE
    )
    RETURNING * INTO v_restr;

    IF p_restriction_type = 'banned_permanent' THEN
        UPDATE public.profiles
        SET account_status = 'banned',
            updated_at = v_now
        WHERE id = p_user_id;
    END IF;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'ban_member', 'user', p_user_id::text,
        jsonb_build_object(
            'restrictionType', p_restriction_type,
            'scope', COALESCE(NULLIF(p_scope, ''), 'all'),
            'expiresAt', p_expires_at,
            'reason', p_reason,
            'restrictionId', v_restr.id,
            'atomic', true
        ),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'restriction', to_jsonb(v_restr), 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_ban_member_atomic(UUID, VARCHAR, VARCHAR, VARCHAR, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_ban_member_atomic(UUID, VARCHAR, VARCHAR, VARCHAR, TEXT, TIMESTAMPTZ) TO service_role;

-- 8.4 Unban member + reset account_status + audit
CREATE OR REPLACE FUNCTION public.admin_unban_member_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_reason TEXT DEFAULT 'Restriction lifted by administrator'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Restriction lifted by administrator');
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Member not found.');
    END IF;

    UPDATE public.user_restrictions
    SET active = FALSE,
        lifted_at = v_now,
        lifted_by = p_actor_id,
        lift_reason = v_reason
    WHERE user_id = p_user_id
      AND active = TRUE;

    IF v_prof.account_status = 'banned' THEN
        UPDATE public.profiles
        SET account_status = CASE WHEN v_prof.deleted_at IS NOT NULL THEN 'deactivated' ELSE 'active' END,
            updated_at = v_now
        WHERE id = p_user_id;
    END IF;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'unban_member', 'user', p_user_id::text,
        jsonb_build_object('reason', v_reason, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_unban_member_atomic(UUID, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_unban_member_atomic(UUID, VARCHAR, TEXT) TO service_role;

-- 8.5 Assign moderator + promote profile role + audit
CREATE OR REPLACE FUNCTION public.admin_assign_moderator_atomic(
    p_assign_id TEXT,
    p_user_id UUID,
    p_username VARCHAR,
    p_room_id VARCHAR,
    p_gender_focus VARCHAR,
    p_actor_id VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_assign public.moderator_assignments%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_prev_role TEXT;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    IF EXISTS (SELECT 1 FROM public.guest_sessions WHERE id = p_user_id) THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Guest sessions cannot be promoted to Moderator.');
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Registered Member profile not found. Moderators must be existing registered members.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Admin accounts cannot be reassigned as moderators.');
    END IF;
    IF v_prof.deleted_at IS NOT NULL OR v_prof.account_status IN ('deactivated', 'banned') THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Conflict: Deactivated or banned members cannot be assigned moderator privileges.');
    END IF;

    v_prev_role := v_prof.role::text;

    BEGIN
        INSERT INTO public.moderator_assignments (
            id, user_id, username, room_id, gender_focus, status, assigned_by, created_at, updated_at
        ) VALUES (
            p_assign_id,
            p_user_id,
            pg_catalog.substr(COALESCE(NULLIF(pg_catalog.btrim(p_username), ''), v_prof.nickname, 'Moderator'), 1, 64),
            COALESCE(NULLIF(pg_catalog.btrim(p_room_id), ''), 'all'),
            CASE WHEN p_gender_focus IN ('male', 'female', 'other') THEN p_gender_focus ELSE 'other' END,
            'active',
            p_actor_id,
            v_now,
            v_now
        )
        RETURNING * INTO v_assign;
    EXCEPTION
        WHEN unique_violation THEN
            RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Duplicate assignment: Member is already assigned as moderator for this scope.');
    END;

    IF v_prof.role <> 'moderator'::public.user_role THEN
        UPDATE public.profiles
        SET role = 'moderator'::public.user_role,
            updated_at = v_now
        WHERE id = p_user_id;
    END IF;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'assign_moderator', 'moderator', p_user_id::text,
        jsonb_build_object(
            'assignmentId', v_assign.id,
            'roomId', v_assign.room_id,
            'gender', v_assign.gender_focus,
            'previousRole', v_prev_role,
            'newRole', 'moderator',
            'atomic', true
        ),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 201, 'moderator', to_jsonb(v_assign), 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_assign_moderator_atomic(TEXT, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_assign_moderator_atomic(TEXT, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR) TO service_role;

-- 8.6 Suspend moderator + demote role safely (preserve member) + audit
CREATE OR REPLACE FUNCTION public.admin_suspend_moderator_atomic(
    p_identifier TEXT,
    p_actor_id VARCHAR,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_target_uid UUID;
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_active_left INTEGER := 0;
    v_is_assignment_id BOOLEAN := false;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 400, 'error', 'A suspension reason is required.');
    END IF;

    SELECT user_id INTO v_target_uid
    FROM public.moderator_assignments
    WHERE id::text = p_identifier
    LIMIT 1;

    IF v_target_uid IS NOT NULL THEN
        v_is_assignment_id := true;
    ELSE
        BEGIN
            v_target_uid := pg_catalog.regexp_replace(p_identifier, '^prof_mod_', '')::uuid;
        EXCEPTION
            WHEN invalid_text_representation THEN
                RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator assignment not found.');
        END;
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = v_target_uid FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator record not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Admin accounts cannot be modified here.');
    END IF;

    IF v_is_assignment_id THEN
        UPDATE public.moderator_assignments
        SET status = 'suspended',
            suspended_by = p_actor_id,
            suspend_reason = p_reason,
            suspended_at = v_now,
            updated_at = v_now
        WHERE id::text = p_identifier;
    ELSE
        UPDATE public.moderator_assignments
        SET status = 'suspended',
            suspended_by = p_actor_id,
            suspend_reason = p_reason,
            suspended_at = v_now,
            updated_at = v_now
        WHERE user_id = v_target_uid;
    END IF;

    SELECT COUNT(*) INTO v_active_left
    FROM public.moderator_assignments
    WHERE user_id = v_target_uid AND status = 'active';

    IF v_active_left = 0 AND v_prof.role = 'moderator'::public.user_role THEN
        UPDATE public.profiles
        SET role = 'user'::public.user_role,
            updated_at = v_now
        WHERE id = v_target_uid;
    END IF;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'suspend_moderator', 'moderator', v_target_uid::text,
        jsonb_build_object('reason', p_reason, 'identifier', p_identifier, 'isAssignmentId', v_is_assignment_id, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'status', 'suspended', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_suspend_moderator_atomic(TEXT, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_suspend_moderator_atomic(TEXT, VARCHAR, TEXT) TO service_role;

-- 8.7 Restore moderator + role + audit
CREATE OR REPLACE FUNCTION public.admin_restore_moderator_atomic(
    p_identifier TEXT,
    p_actor_id VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_target_uid UUID;
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_is_assignment_id BOOLEAN := false;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT user_id INTO v_target_uid
    FROM public.moderator_assignments
    WHERE id::text = p_identifier
    LIMIT 1;

    IF v_target_uid IS NOT NULL THEN
        v_is_assignment_id := true;
    ELSE
        BEGIN
            v_target_uid := pg_catalog.regexp_replace(p_identifier, '^prof_mod_', '')::uuid;
        EXCEPTION
            WHEN invalid_text_representation THEN
                RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator assignment not found.');
        END;
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = v_target_uid FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator record not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Admin accounts cannot be modified here.');
    END IF;
    IF v_prof.deleted_at IS NOT NULL OR v_prof.account_status IN ('deactivated', 'banned') THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Conflict: Underlying member account is deactivated or banned.');
    END IF;

    IF v_is_assignment_id THEN
        UPDATE public.moderator_assignments
        SET status = 'active',
            suspended_by = NULL,
            suspend_reason = NULL,
            suspended_at = NULL,
            updated_at = v_now
        WHERE id::text = p_identifier;
    ELSE
        UPDATE public.moderator_assignments
        SET status = 'active',
            suspended_by = NULL,
            suspend_reason = NULL,
            suspended_at = NULL,
            updated_at = v_now
        WHERE user_id = v_target_uid;
    END IF;

    UPDATE public.profiles
    SET role = 'moderator'::public.user_role,
        updated_at = v_now
    WHERE id = v_target_uid;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'restore_moderator', 'moderator', v_target_uid::text,
        jsonb_build_object('identifier', p_identifier, 'isAssignmentId', v_is_assignment_id, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'status', 'active', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_restore_moderator_atomic(TEXT, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_restore_moderator_atomic(TEXT, VARCHAR) TO service_role;

-- 8.8 Revoke moderator assignment + preserve member account + audit
CREATE OR REPLACE FUNCTION public.admin_revoke_moderator_atomic(
    p_identifier TEXT,
    p_actor_id VARCHAR,
    p_reason TEXT DEFAULT 'Moderator privileges revoked by Administrator'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_target_uid UUID;
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_remaining INTEGER := 0;
    v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Moderator privileges revoked by Administrator');
    v_is_assignment_id BOOLEAN := false;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT user_id INTO v_target_uid
    FROM public.moderator_assignments
    WHERE id::text = p_identifier
    LIMIT 1;

    IF v_target_uid IS NOT NULL THEN
        v_is_assignment_id := true;
    ELSE
        BEGIN
            v_target_uid := pg_catalog.regexp_replace(p_identifier, '^prof_mod_', '')::uuid;
        EXCEPTION
            WHEN invalid_text_representation THEN
                RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator assignment not found.');
        END;
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = v_target_uid FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Moderator record not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Admin accounts cannot be modified here.');
    END IF;

    IF v_is_assignment_id THEN
        DELETE FROM public.moderator_assignments
        WHERE id::text = p_identifier;
    ELSE
        DELETE FROM public.moderator_assignments
        WHERE user_id = v_target_uid;
    END IF;

    SELECT COUNT(*) INTO v_remaining
    FROM public.moderator_assignments
    WHERE user_id = v_target_uid AND status = 'active';

    IF v_remaining = 0 AND v_prof.role = 'moderator'::public.user_role THEN
        UPDATE public.profiles
        SET role = 'user'::public.user_role,
            updated_at = v_now
        WHERE id = v_target_uid;
    END IF;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'revoke_moderator', 'moderator', v_target_uid::text,
        jsonb_build_object('reason', v_reason, 'identifier', p_identifier, 'isAssignmentId', v_is_assignment_id, 'atomic', true),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'message', 'Moderator role revoked; Member account preserved.', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_moderator_atomic(TEXT, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revoke_moderator_atomic(TEXT, VARCHAR, TEXT) TO service_role;

-- 8.9 Promote member to Super User + audit
CREATE OR REPLACE FUNCTION public.admin_promote_super_user_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_updated public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_prev_role TEXT;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 400, 'error', 'Governance justification reason is required.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.guest_sessions WHERE id = p_user_id) THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Guests cannot hold Super User privileges.');
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Registered member profile not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Administrator role cannot be downgraded or altered here.');
    END IF;
    IF v_prof.role = 'super_user'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Conflict: User is already a Super User.');
    END IF;
    IF v_prof.deleted_at IS NOT NULL OR v_prof.account_status IN ('deactivated', 'banned') THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Conflict: Cannot promote a deactivated or banned member.');
    END IF;

    v_prev_role := COALESCE(v_prof.role::text, 'user');

    UPDATE public.profiles
    SET role = 'super_user'::public.user_role,
        updated_at = v_now
    WHERE id = p_user_id
    RETURNING * INTO v_updated;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'promote_super_user', 'super_user', p_user_id::text,
        jsonb_build_object(
            'previousRole', v_prev_role,
            'newRole', 'super_user',
            'nickname', v_updated.nickname,
            'reason', p_reason,
            'atomic', true
        ),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'profile', to_jsonb(v_updated), 'previousRole', v_prev_role, 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_promote_super_user_atomic(UUID, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_promote_super_user_atomic(UUID, VARCHAR, TEXT) TO service_role;

-- 8.10 Downgrade Super User to standard member + audit
CREATE OR REPLACE FUNCTION public.admin_downgrade_super_user_atomic(
    p_user_id UUID,
    p_actor_id VARCHAR,
    p_reason TEXT DEFAULT 'Super User privileges revoked by Administrator'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_prof public.profiles%ROWTYPE;
    v_now TIMESTAMPTZ := pg_catalog.timezone('utc'::text, pg_catalog.now());
    v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Super User privileges revoked by Administrator');
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND pg_catalog.session_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'Unauthorized: service_role required.';
    END IF;

    SELECT * INTO v_prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 404, 'error', 'Account not found.');
    END IF;
    IF v_prof.role = 'admin'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 403, 'error', 'Forbidden: Existing Administrator accounts cannot be downgraded or revoked.');
    END IF;
    IF v_prof.role <> 'super_user'::public.user_role THEN
        RETURN jsonb_build_object('ok', false, 'httpStatus', 409, 'error', 'Conflict: Target account does not currently hold Super User role.');
    END IF;

    UPDATE public.profiles
    SET role = 'user'::public.user_role,
        updated_at = v_now
    WHERE id = p_user_id;

    INSERT INTO public.moderation_audit_logs (
        actor_id, actor_nickname, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
        p_actor_id, p_actor_id, 'admin', 'downgrade_super_user', 'super_user', p_user_id::text,
        jsonb_build_object(
            'previousRole', 'super_user',
            'newRole', 'user',
            'nickname', v_prof.nickname,
            'reason', v_reason,
            'atomic', true
        ),
        v_now
    );

    RETURN jsonb_build_object('ok', true, 'httpStatus', 200, 'previousRole', 'super_user', 'newRole', 'user', 'auditRecorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_downgrade_super_user_atomic(UUID, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_downgrade_super_user_atomic(UUID, VARCHAR, TEXT) TO service_role;
