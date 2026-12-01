-- =============================================================================
-- CHATLUSTORA — GLOBAL AUDIO CALLING DEFAULT ACTIVATION & BACKFILL
-- Migration: 20261202000002_global_audio_calling_default_activation.sql
-- Description:
--   1. Updates default for public.profiles.audio_call_enabled to TRUE so all
--      newly created member accounts automatically have Audio Calling enabled.
--   2. Executes a one-time database backfill updating existing member profiles to
--      audio_call_enabled = TRUE, as explicitly authorized by the project owner.
--   3. Guarantees NOT NULL constraint on audio_call_enabled.
--   4. Preserves video_call_enabled preferences and all existing RLS policies,
--      indexes, triggers, and foreign key relationships.
-- =============================================================================

-- 1. Ensure audio_call_enabled column exists on public.profiles
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS audio_call_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- 2. Update column default to TRUE for all newly created registered profiles
ALTER TABLE public.profiles
  ALTER COLUMN audio_call_enabled SET DEFAULT TRUE;

-- 3. One-time database backfill: enable Audio Calling for all existing member accounts
UPDATE public.profiles
SET audio_call_enabled = TRUE;

-- 4. Enforce NOT NULL constraint
ALTER TABLE public.profiles
  ALTER COLUMN audio_call_enabled SET NOT NULL;
