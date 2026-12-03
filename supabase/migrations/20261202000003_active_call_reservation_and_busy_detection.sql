-- =============================================================================
-- CHATLUSTORA — ACTIVE CALL RESERVATION, BUSY DETECTION & OUTCOME SCHEMA
-- Migration: 20261202000003_active_call_reservation_and_busy_detection.sql
-- Description:
--   1. Adds `outcome` column to public.call_sessions to track distinct call
--      termination outcomes ('declined', 'busy', 'connected_elsewhere', 'accepted',
--      'no_answer', 'cancelled', 'failed').
--   2. Provisions public.call_active_reservations table to provide server-authoritative,
--      concurrency-safe participant reservation preventing multiple simultaneous
--      active calls for either caller or callee across isolates.
--   3. Adds partial unique indexes on public.call_sessions for defense-in-depth.
--   4. Attaches atomic triggers to synchronize reservations on call creation and cleanup.
--   5. Enforces RLS and grants strictly to service_role.
-- =============================================================================

-- 1. Ensure outcome column exists on public.call_sessions
ALTER TABLE public.call_sessions
  ADD COLUMN IF NOT EXISTS outcome VARCHAR(32);

-- 2. Provision public.call_active_reservations table
CREATE TABLE IF NOT EXISTS public.call_active_reservations (
  participant_id UUID PRIMARY KEY,
  call_id UUID NOT NULL REFERENCES public.call_sessions(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL CHECK (role IN ('initiator', 'callee')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_call_active_reservations_call_id
  ON public.call_active_reservations(call_id);

-- 3. Partial Unique Indexes on call_sessions (Defense-in-depth)
CREATE UNIQUE INDEX IF NOT EXISTS uq_call_sessions_active_callee
  ON public.call_sessions (callee_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS uq_call_sessions_active_initiator
  ON public.call_sessions (initiator_id)
  WHERE status = 'active';

-- 4. Automatic Reservation Sync Trigger on Insert
CREATE OR REPLACE FUNCTION public.fn_sync_call_active_reservation_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NEW.status = 'active' THEN
    -- Atomically reserve initiator
    INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
    VALUES (NEW.initiator_id, NEW.id, 'initiator', NEW.started_at);

    -- Atomically reserve callee
    INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)
    VALUES (NEW.callee_id, NEW.id, 'callee', NEW.started_at);
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_call_active_reservation_insert ON public.call_sessions;
CREATE TRIGGER trg_sync_call_active_reservation_insert
  AFTER INSERT ON public.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_call_active_reservation_insert();

-- 5. Automatic Reservation Cleanup Trigger on Terminal State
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

-- 6. RLS and Security
ALTER TABLE public.call_active_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.call_active_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.call_active_reservations TO service_role;
