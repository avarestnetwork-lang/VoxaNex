-- =============================================================================
-- CHATLUSTORA — ACTIVE CALL RESERVATION, BUSY DETECTION & OUTCOME SCHEMA
-- Migration: 20261202000003_active_call_reservation_and_busy_detection.sql
-- Description:
--   1. Runs preflight audit on public.call_sessions to ensure no duplicate active
--      participant rows exist before enforcing uniqueness or backfilling.
--      Fails closed with manual inspection guidance rather than arbitrarily
--      discarding active calls.
--   2. Adds `outcome` column to public.call_sessions to track distinct call
--      termination outcomes ('declined', 'busy', 'connected_elsewhere', 'accepted',
--      'no_answer', 'cancelled', 'failed').
--   3. Provisions public.call_active_reservations table as the single
--      server-authoritative, concurrency-safe participant reservation store.
--   4. Adds partial unique indexes on public.call_sessions for defense-in-depth.
--   5. Attaches atomic triggers as the single authoritative reservation creation
--      and cleanup mechanism.
--   6. Deterministically backfills reservations for pre-existing active calls.
--   7. Enforces RLS and least-privilege grants strictly to service_role.
-- =============================================================================

-- 1. Preflight Audit for Pre-Existing Active Calls
-- Stops BEFORE any DDL or backfill if duplicate active participants exist,
-- preventing partial migration state or silent call loss.
DO $$
DECLARE
  v_self_call_count INTEGER := 0;
  v_dup_participant_count INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_self_call_count
  FROM public.call_sessions
  WHERE status = 'active'
    AND initiator_id = callee_id;

  IF v_self_call_count > 0 THEN
    RAISE EXCEPTION
      'Preflight Failure: % active self-call row(s) detected in public.call_sessions (initiator_id = callee_id). Inspect manually with: SELECT id, conversation_id, initiator_id, callee_id, signaling_state, started_at FROM public.call_sessions WHERE status = ''active'' AND initiator_id = callee_id;',
      v_self_call_count;
  END IF;

  SELECT COUNT(*) INTO v_dup_participant_count
  FROM (
    SELECT participant_id
    FROM (
      SELECT initiator_id AS participant_id FROM public.call_sessions WHERE status = 'active'
      UNION ALL
      SELECT callee_id AS participant_id FROM public.call_sessions WHERE status = 'active'
    ) active_participants
    GROUP BY participant_id
    HAVING COUNT(*) > 1
  ) dup_participants;

  IF v_dup_participant_count > 0 THEN
    RAISE EXCEPTION
      'Preflight Failure: % participant(s) hold multiple status=''active'' rows in public.call_sessions. Resolve conflicting active rows manually before applying this migration. Inspect with: SELECT participant_id, COUNT(*) AS active_count, ARRAY_AGG(call_id ORDER BY started_at DESC) AS call_ids FROM (SELECT id AS call_id, initiator_id AS participant_id, started_at FROM public.call_sessions WHERE status = ''active'' UNION ALL SELECT id AS call_id, callee_id AS participant_id, started_at FROM public.call_sessions WHERE status = ''active'') t GROUP BY participant_id HAVING COUNT(*) > 1;',
      v_dup_participant_count;
  END IF;
END $$;

-- 2. Ensure outcome column exists on public.call_sessions
ALTER TABLE public.call_sessions
  ADD COLUMN IF NOT EXISTS outcome VARCHAR(32);

-- 3. Provision public.call_active_reservations table
CREATE TABLE IF NOT EXISTS public.call_active_reservations (
  participant_id UUID PRIMARY KEY,
  call_id UUID NOT NULL REFERENCES public.call_sessions(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL CHECK (role IN ('initiator', 'callee')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_call_active_reservations_call_id
  ON public.call_active_reservations(call_id);

-- 4. Partial Unique Indexes on call_sessions (Defense-in-depth)
CREATE UNIQUE INDEX IF NOT EXISTS uq_call_sessions_active_callee
  ON public.call_sessions (callee_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS uq_call_sessions_active_initiator
  ON public.call_sessions (initiator_id)
  WHERE status = 'active';

-- 5. Authoritative Atomic Reservation Sync Trigger on Insert
CREATE OR REPLACE FUNCTION public.fn_sync_call_active_reservation_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_reserved_at TIMESTAMPTZ;
BEGIN
  IF NEW.status = 'active' THEN
    v_reserved_at := COALESCE(NEW.started_at, timezone('utc'::text, now()));

    -- Atomically reserve initiator
    INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
    VALUES (NEW.initiator_id, NEW.id, 'initiator', v_reserved_at);

    -- Atomically reserve callee
    INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
    VALUES (NEW.callee_id, NEW.id, 'callee', v_reserved_at);
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_call_active_reservation_insert ON public.call_sessions;
CREATE TRIGGER trg_sync_call_active_reservation_insert
  AFTER INSERT ON public.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_call_active_reservation_insert();

-- 6. Authoritative Atomic Reservation Cleanup Trigger on Terminal State
CREATE OR REPLACE FUNCTION public.fn_sync_call_active_reservation_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    DELETE FROM public.call_active_reservations WHERE call_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_call_active_reservation_update ON public.call_sessions;
CREATE TRIGGER trg_sync_call_active_reservation_update
  AFTER UPDATE OF status ON public.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_call_active_reservation_update();

-- 7. Deterministic Backfill for Pre-Existing Active Calls
-- Ensures active calls started before this migration are safely reserved.
DO $$
BEGIN
  -- On idempotent re-run, purge any orphaned rows pointing to non-active calls
  DELETE FROM public.call_active_reservations r
  USING public.call_sessions c
  WHERE r.call_id = c.id
    AND c.status <> 'active';

  -- Backfill initiator reservations for pre-existing active calls
  INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
  SELECT
    s.initiator_id,
    s.id,
    'initiator',
    COALESCE(s.started_at, timezone('utc'::text, now()))
  FROM public.call_sessions s
  WHERE s.status = 'active'
    AND NOT EXISTS (
      SELECT 1
      FROM public.call_active_reservations r
      WHERE r.participant_id = s.initiator_id
        AND r.call_id = s.id
    );

  -- Backfill callee reservations for pre-existing active calls
  INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
  SELECT
    s.callee_id,
    s.id,
    'callee',
    COALESCE(s.started_at, timezone('utc'::text, now()))
  FROM public.call_sessions s
  WHERE s.status = 'active'
    AND NOT EXISTS (
      SELECT 1
      FROM public.call_active_reservations r
      WHERE r.participant_id = s.callee_id
        AND r.call_id = s.id
    );
END $$;

-- 8. RLS and Least-Privilege Security
ALTER TABLE public.call_active_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.call_active_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.call_active_reservations TO service_role;

REVOKE ALL ON FUNCTION public.fn_sync_call_active_reservation_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_sync_call_active_reservation_update() FROM PUBLIC, anon, authenticated;
