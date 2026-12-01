-- ChatLustora durable calling schema and strict opt-in preferences.
-- Forward-only and idempotent. No existing application tables or data are dropped.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS audio_call_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS video_call_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.profiles
  ALTER COLUMN audio_call_enabled SET DEFAULT FALSE,
  ALTER COLUMN video_call_enabled SET DEFAULT FALSE;

UPDATE public.profiles SET audio_call_enabled = FALSE WHERE audio_call_enabled IS NULL;
UPDATE public.profiles SET video_call_enabled = FALSE WHERE video_call_enabled IS NULL;

ALTER TABLE public.profiles
  ALTER COLUMN audio_call_enabled SET NOT NULL,
  ALTER COLUMN video_call_enabled SET NOT NULL;

CREATE TABLE IF NOT EXISTS public.call_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  initiator_id UUID NOT NULL,
  callee_id UUID NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('voice', 'video')),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('audio', 'video')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'ended', 'rejected', 'missed', 'failed')),
  signaling_state TEXT NOT NULL DEFAULT 'initiated'
    CHECK (signaling_state IN ('initiated', 'ringing', 'connecting', 'accepted', 'active', 'rejected', 'missed', 'timed_out', 'ended', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  ended_reason TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0)
);

CREATE TABLE IF NOT EXISTS public.webrtc_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID NOT NULL REFERENCES public.call_sessions(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL,
  receiver_id UUID NOT NULL,
  signal_type TEXT NOT NULL
    CHECK (signal_type IN ('offer', 'answer', 'ice_candidate', 'mute_state', 'hangup')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_call_sessions_initiator_active
  ON public.call_sessions (initiator_id, started_at DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_call_sessions_callee_active
  ON public.call_sessions (callee_id, started_at DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_call_sessions_conversation_status
  ON public.call_sessions (conversation_id, status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_webrtc_signals_call_receiver_created
  ON public.webrtc_signals (call_id, receiver_id, created_at ASC);

CREATE OR REPLACE FUNCTION public.call_participant_identity_is_valid(p_participant_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_is_profile BOOLEAN;
  v_is_active_guest BOOLEAN;
BEGIN
  IF p_participant_id IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_participant_id
  ) INTO v_is_profile;

  SELECT EXISTS (
    SELECT 1
    FROM public.guest_sessions g
    WHERE g.id = p_participant_id
      AND g.is_revoked = FALSE
      AND g.expires_at > NOW()
  ) INTO v_is_active_guest;

  RETURN (v_is_profile AND NOT v_is_active_guest)
      OR (v_is_active_guest AND NOT v_is_profile);
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_call_session_participant_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_initiator_is_guest BOOLEAN;
  v_callee_is_guest BOOLEAN;
BEGIN
  IF NOT public.call_participant_identity_is_valid(NEW.initiator_id) THEN
    RAISE EXCEPTION 'Invalid or inactive call initiator identity'
      USING ERRCODE = '23514';
  END IF;

  IF NOT public.call_participant_identity_is_valid(NEW.callee_id) THEN
    RAISE EXCEPTION 'Invalid or inactive call recipient identity'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.initiator_id = NEW.callee_id THEN
    RAISE EXCEPTION 'Call participants must be different identities'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.media_kind = 'audio' AND NEW.mode <> 'voice')
     OR (NEW.media_kind = 'video' AND NEW.mode <> 'video') THEN
    RAISE EXCEPTION 'Call mode and media kind do not match'
      USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.guest_sessions g WHERE g.id = NEW.initiator_id
  ) INTO v_initiator_is_guest;

  SELECT EXISTS (
    SELECT 1 FROM public.guest_sessions g WHERE g.id = NEW.callee_id
  ) INTO v_callee_is_guest;

  IF NEW.media_kind = 'video' AND (v_initiator_is_guest OR v_callee_is_guest) THEN
    RAISE EXCEPTION 'Guest participants are restricted to audio calls'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_webrtc_signal_participant_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_initiator_id UUID;
  v_callee_id UUID;
  v_call_status TEXT;
BEGIN
  SELECT c.initiator_id, c.callee_id, c.status
    INTO v_initiator_id, v_callee_id, v_call_status
  FROM public.call_sessions c
  WHERE c.id = NEW.call_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced call session does not exist'
      USING ERRCODE = '23503';
  END IF;

  IF v_call_status <> 'active' THEN
    RAISE EXCEPTION 'Cannot add signaling data to a terminal call'
      USING ERRCODE = '23514';
  END IF;

  IF NOT (
    (NEW.sender_id = v_initiator_id AND NEW.receiver_id = v_callee_id)
    OR
    (NEW.sender_id = v_callee_id AND NEW.receiver_id = v_initiator_id)
  ) THEN
    RAISE EXCEPTION 'Signal sender and receiver must be opposite call participants'
      USING ERRCODE = '23514';
  END IF;

  IF NOT public.call_participant_identity_is_valid(v_initiator_id)
     OR NOT public.call_participant_identity_is_valid(v_callee_id) THEN
    RAISE EXCEPTION 'Call participant identity is no longer valid'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_enforce_call_session_participant_integrity
  ON public.call_sessions;

CREATE TRIGGER trg_enforce_call_session_participant_integrity
BEFORE INSERT OR UPDATE OF initiator_id, callee_id
ON public.call_sessions
FOR EACH ROW
EXECUTE FUNCTION public.enforce_call_session_participant_integrity();

DROP TRIGGER IF EXISTS trg_enforce_webrtc_signal_participant_integrity
  ON public.webrtc_signals;

CREATE TRIGGER trg_enforce_webrtc_signal_participant_integrity
BEFORE INSERT OR UPDATE OF call_id, sender_id, receiver_id
ON public.webrtc_signals
FOR EACH ROW
EXECUTE FUNCTION public.enforce_webrtc_signal_participant_integrity();

ALTER TABLE public.call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webrtc_signals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.call_sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.webrtc_signals FROM PUBLIC, anon, authenticated;

REVOKE ALL ON TABLE public.call_sessions FROM service_role;
REVOKE ALL ON TABLE public.webrtc_signals FROM service_role;

GRANT SELECT, INSERT, UPDATE ON TABLE public.call_sessions TO service_role;
GRANT SELECT, INSERT ON TABLE public.webrtc_signals TO service_role;

REVOKE ALL ON FUNCTION public.call_participant_identity_is_valid(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_call_session_participant_integrity() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_webrtc_signal_participant_integrity() FROM PUBLIC, anon, authenticated;
