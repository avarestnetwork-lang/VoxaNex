-- =============================================================================
-- CHATLUSTORA — PHASE 1.1: VIDEO PLATFORM SECURITY HARDENING & RLS POLICIES
-- Migration: 20261203000003_phase1_1_video_platform_security_hardening.sql
-- =============================================================================

-- 1. Ensure video_categories includes complete Phase 1.1 taxonomy
INSERT INTO public.video_categories (slug, name, description, icon) VALUES
('trending', '{"en": "Trending", "bn": "ট্রেন্ডিং"}', '{"en": "Trending videos on ChatLustora", "bn": "চ্যাটলুস্টোরার ট্রেন্ডিং ভিডিও"}', '🔥'),
('live-streams', '{"en": "Live & Cam Replays", "bn": "লাইভ ও ক্যাম রিপ্লে"}', '{"en": "Community live cam stream highlights and replays", "bn": "কমিউনিটি লাইভ ক্যাম স্ট্রিম ও রিপ্লে"}', '📡'),
('deshi-culture', '{"en": "Deshi Culture", "bn": "দেশি সংস্কৃতি"}', '{"en": "Bangla and Desi cultural moments", "bn": "বাংলা ও দেশি সাংস্কৃতিক মুহূর্ত"}', '🌺'),
('entertainment', '{"en": "Entertainment", "bn": "বিনোদন"}', '{"en": "Fun, music and entertainment clips", "bn": "মজা, গান ও বিনোদন"}', '🎵'),
('lifestyle', '{"en": "Vlogs & Lifestyle", "bn": "ভ্লগ ও লাইফস্টাইল"}', '{"en": "Daily vlogs and community lifestyle", "bn": "দৈনিক ভ্লগ ও জীবনধারা"}', '🌴'),
('gaming', '{"en": "Gaming", "bn": "গেমিং"}', '{"en": "Game clips and highlights", "bn": "গেম ক্লিপ ও হাইলাইটস"}', '🎮')
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description;

-- 2. Extend public.videos for private R2 keys, visibility, file metadata, and Admin moderation trail
ALTER TABLE public.videos
  ADD COLUMN IF NOT EXISTS r2_object_key TEXT,
  ADD COLUMN IF NOT EXISTS thumbnail_r2_key TEXT,
  ADD COLUMN IF NOT EXISTS mime_type VARCHAR(64),
  ADD COLUMN IF NOT EXISTS file_size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(16) NOT NULL DEFAULT 'public',
  ADD COLUMN IF NOT EXISTS uploader_nickname VARCHAR(64),
  ADD COLUMN IF NOT EXISTS moderation_reason TEXT,
  ADD COLUMN IF NOT EXISTS moderated_by TEXT,
  ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ;

ALTER TABLE public.videos
  ALTER COLUMN status SET DEFAULT 'pending_review',
  ALTER COLUMN video_url DROP NOT NULL,
  ALTER COLUMN thumbnail_url DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'videos_status_check'
  ) THEN
    ALTER TABLE public.videos
      ADD CONSTRAINT videos_status_check
      CHECK (status IN ('pending_review', 'published', 'rejected', 'takedown'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'videos_visibility_check'
  ) THEN
    ALTER TABLE public.videos
      ADD CONSTRAINT videos_visibility_check
      CHECK (visibility IN ('public', 'unlisted', 'private'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_videos_status_visibility_created
  ON public.videos(status, visibility, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_uploader_id
  ON public.videos(uploader_id);

-- 3. Extend video_reports for Admin triage resolution tracking
ALTER TABLE public.video_reports
  ADD COLUMN IF NOT EXISTS resolved_by TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT;

-- 4. Extend video_ad_settings for upload limits & audit attribution
ALTER TABLE public.video_ad_settings
  ADD COLUMN IF NOT EXISTS max_upload_size_mb INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS max_video_duration_seconds INTEGER NOT NULL DEFAULT 1800,
  ADD COLUMN IF NOT EXISTS updated_by TEXT;

ALTER TABLE public.video_ad_settings
  ALTER COLUMN vast_url SET DEFAULT 'https://s.magsrv.com/v1/vast.php?idz=6119832';

-- Update placeholder zone (id=0) to verified ExoClick zone 6119832
UPDATE public.video_ad_settings
SET vast_url = 'https://s.magsrv.com/v1/vast.php?idz=6119832',
    updated_at = timezone('utc'::text, now())
WHERE id = 1
  AND (vast_url IS NULL OR vast_url LIKE '%id=0%');

-- 5. Ensure RLS is active across all video platform tables
ALTER TABLE public.video_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_ad_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_ad_events ENABLE ROW LEVEL SECURITY;

-- 6. Tighten column/table grants (prevent anon/authenticated from enumerating reports)
REVOKE SELECT, UPDATE, DELETE ON TABLE public.video_reports FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.video_ad_settings FROM authenticated, anon;
REVOKE UPDATE, DELETE ON TABLE public.videos FROM anon;

GRANT SELECT ON TABLE public.video_categories TO authenticated, anon;
GRANT SELECT ON TABLE public.videos TO authenticated, anon;
GRANT INSERT ON TABLE public.videos TO authenticated;
GRANT INSERT ON TABLE public.video_reports TO authenticated;
GRANT SELECT ON TABLE public.video_ad_settings TO authenticated, anon;
GRANT INSERT ON TABLE public.video_ad_events TO authenticated, anon;
GRANT ALL ON TABLE public.video_categories, public.videos, public.video_reports, public.video_ad_settings, public.video_ad_events TO service_role;

-- 7. Drop any pre-existing loose policies
DROP POLICY IF EXISTS "public_read_published_videos" ON public.videos;
DROP POLICY IF EXISTS "creators_read_own_videos" ON public.videos;
DROP POLICY IF EXISTS "creators_insert_pending_videos" ON public.videos;
DROP POLICY IF EXISTS "public_read_video_categories" ON public.video_categories;
DROP POLICY IF EXISTS "submit_video_reports" ON public.video_reports;
DROP POLICY IF EXISTS "restrict_read_video_reports" ON public.video_reports;
DROP POLICY IF EXISTS "public_read_ad_settings" ON public.video_ad_settings;
DROP POLICY IF EXISTS "restrict_update_ad_settings" ON public.video_ad_settings;
DROP POLICY IF EXISTS "insert_ad_events" ON public.video_ad_events;

-- 8. Fail-closed RLS Policies
CREATE POLICY "public_read_published_videos" ON public.videos
    FOR SELECT USING (status = 'published' AND visibility = 'public');

CREATE POLICY "creators_read_own_videos" ON public.videos
    FOR SELECT TO authenticated
    USING (auth.uid() = uploader_id);

CREATE POLICY "creators_insert_pending_videos" ON public.videos
    FOR INSERT TO authenticated
    WITH CHECK (status = 'pending_review' AND auth.uid() = uploader_id);

CREATE POLICY "public_read_video_categories" ON public.video_categories
    FOR SELECT USING (true);

CREATE POLICY "submit_video_reports" ON public.video_reports
    FOR INSERT TO authenticated
    WITH CHECK (reporter_user_id = auth.uid());

CREATE POLICY "public_read_ad_settings" ON public.video_ad_settings
    FOR SELECT USING (true);

CREATE POLICY "insert_ad_events" ON public.video_ad_events
    FOR INSERT WITH CHECK (true);
