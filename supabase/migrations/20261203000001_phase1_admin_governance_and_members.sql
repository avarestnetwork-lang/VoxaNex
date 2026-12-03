-- =============================================================================
-- CHATLUSTORA — PHASE 1: ADMIN CONTROL CENTER, MEMBER MANAGEMENT & ROLE GOVERNANCE
-- Migration: 20261203000001_phase1_admin_governance_and_members.sql
--
-- Purpose:
--   1. Add 'super_user' to public.user_role enum (non-destructive).
--   2. Add structured soft-deactivation / status columns to public.profiles
--      while preserving all existing rows, calling defaults, and preferences.
--   3. Harden public.protect_profile_role() to protect role, account_status,
--      and deactivation metadata while permitting verified service_role backend
--      governance operations.
--   4. Create durable public.moderator_assignments table for room-scoped or
--      global moderator privileges and suspension tracking.
--   5. Add audit log target/action indexes for fast governance history queries.
--
-- Execution: DO NOT auto-apply in CI/agent. Apply manually via Supabase SQL Editor
--            or Supabase CLI after operator review.
-- =============================================================================

-- 1. Extend user_role enum safely to support 'super_user'
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'super_user';

-- 2. Additive soft-deactivation and account governance columns on public.profiles
ALTER TABLE IF EXISTS public.profiles
  ADD COLUMN IF NOT EXISTS account_status VARCHAR(24) NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deactivated_by VARCHAR(64),
  ADD COLUMN IF NOT EXISTS deactivation_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_profiles_account_status
  ON public.profiles(account_status);

CREATE INDEX IF NOT EXISTS idx_profiles_deleted_at
  ON public.profiles(deleted_at);

-- 3. Update role & status protection trigger so backend service_role Admin
--    governance endpoints can update roles/statuses safely while blocking
--    self-escalation or client tampering.
CREATE OR REPLACE FUNCTION public.protect_profile_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    jwt_role TEXT;
    is_trusted_backend BOOLEAN;
BEGIN
    jwt_role := COALESCE(current_setting('request.jwt.claim.role', true), '');
    is_trusted_backend := (auth.role() = 'service_role') OR (jwt_role = 'service_role');

    IF (
        OLD.role IS DISTINCT FROM NEW.role
        OR OLD.account_status IS DISTINCT FROM NEW.account_status
        OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
        OR OLD.deactivated_at IS DISTINCT FROM NEW.deactivated_at
        OR OLD.deactivated_by IS DISTINCT FROM NEW.deactivated_by
        OR OLD.deactivation_reason IS DISTINCT FROM NEW.deactivation_reason
    ) THEN
        IF NOT is_trusted_backend AND NOT public.is_admin() THEN
            RAISE EXCEPTION 'Unauthorized: Insufficient privileges to modify access role or account status.';
        END IF;
    END IF;

    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_role ON public.profiles;
CREATE TRIGGER trg_protect_profile_role
BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.protect_profile_role();

-- 4. Durable Moderator Assignments table
CREATE TABLE IF NOT EXISTS public.moderator_assignments (
    id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    username VARCHAR(64) NOT NULL,
    room_id VARCHAR(128) NOT NULL DEFAULT 'all',
    gender_focus VARCHAR(16) NOT NULL DEFAULT 'other',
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

DROP POLICY IF EXISTS "Admins can view moderator assignments" ON public.moderator_assignments;
CREATE POLICY "Admins can view moderator assignments"
  ON public.moderator_assignments
  FOR SELECT
  USING (public.is_admin());

-- 5. Indexes on moderation_audit_logs for Admin governance & Super User history
CREATE INDEX IF NOT EXISTS idx_mod_audit_target_created
  ON public.moderation_audit_logs(target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mod_audit_action_created
  ON public.moderation_audit_logs(action, created_at DESC);
