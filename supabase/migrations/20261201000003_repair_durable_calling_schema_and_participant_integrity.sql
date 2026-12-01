-- =============================================================================
-- CHATLUSTORA — REPAIR DURABLE CALLING SCHEMA & PARTICIPANT INTEGRITY
-- Migration: 20261201000003_repair_durable_calling_schema_and_participant_integrity.sql
-- Description:
--   1. Ensures calling preference columns (audio_call_enabled, video_call_enabled)
--      exist on public.profiles with default TRUE and backfills NULLs.
--   2. Provisions public.call_sessions with all required columns, indices, and state tracking.
--   3. Provisions public.webrtc_signals with call references, signaling types, and payload storage.
--   4. Implements safe participant referential integrity verifying participant IDs against
--      either public.profiles or public.guest_sessions.
--   5. Enables RLS on call_sessions and webrtc_signals, restricting direct access strictly to service_role.
-- =============================================================================

-- 1. Profile Calling Preferences
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS audio_call_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS video_call_enabled BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE public.profiles
SET
  audio_call_enabled = COALESCE(audio_call_enabled, TRUE),
  video_call_enabled = COALESCE(video_call_enabled, TRUE)
WHERE audio_call_enabled IS NULL OR video_call_enabled IS NULL;

-- 2. Call Sessions Table
CREATE TABLE IF NOT EXISTS public.call_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id UUID REFERENCES public.chat_rooms(id) ON DELETE SET NULL,
    conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
    initiator_id UUID NOT NULL,
    callee_id UUID NOT NULL,
    mode VARCHAR(16) NOT NULL DEFAULT 'video',
    media_kind VARCHAR(16) NOT NULL DEFAULT 'video',
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    signaling_state VARCHAR(32) NOT NULL DEFAULT 'ringing',
    started_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    ended_at TIMESTAMPTZ,
    ended_reason TEXT,
    duration_seconds INTEGER
);

CREATE INDEX IF NOT EXISTS idx_call_sessions_conv_status
  ON public.call_sessions(conversation_id, status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_call_sessions_initiator
  ON public.call_sessions(initiator_id);

CREATE INDEX IF NOT EXISTS idx_call_sessions_callee
  ON public.call_sessions(callee_id);

-- 3. WebRTC Signals Table
CREATE TABLE IF NOT EXISTS public.webrtc_signals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    call_id UUID NOT NULL REFERENCES public.call_sessions(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL,
    receiver_id UUID NOT NULL,
    signal_type VARCHAR(32) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_webrtc_signals_call_id
  ON public.webrtc_signals(call_id, created_at ASC);

-- 4. Participant Referential Integrity Validation Function & Trigger
CREATE OR REPLACE FUNCTION public.fn_validate_call_participant()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_initiator_exists BOOLEAN;
  v_callee_exists BOOLEAN;
BEGIN
  -- Check initiator in profiles or active unrevoked guest_sessions
  SELECT (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.initiator_id)
    OR
    EXISTS (SELECT 1 FROM public.guest_sessions WHERE id = NEW.initiator_id AND is_revoked = FALSE AND expires_at > NOW())
  ) INTO v_initiator_exists;

  IF NOT v_initiator_exists THEN
    RAISE EXCEPTION 'Invalid initiator_id %: must exist in public.profiles or active public.guest_sessions', NEW.initiator_id;
  END IF;

  -- Check callee in profiles or active unrevoked guest_sessions
  SELECT (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.callee_id)
    OR
    EXISTS (SELECT 1 FROM public.guest_sessions WHERE id = NEW.callee_id AND is_revoked = FALSE AND expires_at > NOW())
  ) INTO v_callee_exists;

  IF NOT v_callee_exists THEN
    RAISE EXCEPTION 'Invalid callee_id %: must exist in public.profiles or active public.guest_sessions', NEW.callee_id;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_call_participant ON public.call_sessions;
CREATE TRIGGER trg_validate_call_participant
  BEFORE INSERT OR UPDATE OF initiator_id, callee_id ON public.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_call_participant();

-- 5. RLS & Access Security
ALTER TABLE public.call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webrtc_signals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.call_sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.webrtc_signals FROM PUBLIC, anon, authenticated;

GRANT ALL ON public.call_sessions TO service_role;
GRANT ALL ON public.webrtc_signals TO service_role;
