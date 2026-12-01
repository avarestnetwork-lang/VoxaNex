-- =============================================================================
-- CHATLUSTORA — CALLING PREFERENCES & GUEST AUDIO CALLING SCHEMA SUPPORT
-- Migration: 20261201000002_calling_preferences_and_guest_audio_calling.sql
-- Description:
--   1. Adds independent registered-member calling preference booleans
--      (audio_call_enabled, video_call_enabled) to public.profiles, both
--      defaulting to TRUE for existing and newly created accounts.
--   2. Removes foreign key constraints linking call_sessions/webrtc_signals
--      participant IDs exclusively to public.profiles(id) so active verified
--      guests (public.guest_sessions.id) can participate in audio calls and
--      WebRTC audio signaling without FK violations.
-- =============================================================================

-- 1. Registered-member calling preference columns (independent, default TRUE)
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS audio_call_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS video_call_enabled BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE public.profiles
SET
  audio_call_enabled = COALESCE(audio_call_enabled, TRUE),
  video_call_enabled = COALESCE(video_call_enabled, TRUE)
WHERE audio_call_enabled IS NULL OR video_call_enabled IS NULL;

-- 2. Allow guest_sessions UUIDs in call_sessions (initiator_id, callee_id)
--    and webrtc_signals (sender_id, receiver_id) while preserving referential
--    integrity for conversation_id and call_id.
DO $$
DECLARE
  fk_record RECORD;
BEGIN
  FOR fk_record IN
    SELECT
      con.conname AS constraint_name,
      rel.relname AS table_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_class ref_rel ON ref_rel.oid = con.confrelid
    JOIN pg_namespace ref_nsp ON ref_nsp.oid = ref_rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname IN ('call_sessions', 'webrtc_signals')
      AND con.contype = 'f'
      AND ref_nsp.nspname = 'public'
      AND ref_rel.relname = 'profiles'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I',
      fk_record.table_name,
      fk_record.constraint_name
    );
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_call_sessions_conv_status
  ON public.call_sessions(conversation_id, status, started_at DESC);
