-- =============================================================================
-- CHATLUSTORA — VIDEO PLATFORM REDESIGN, PLAYER CONTROLS, TAGS, SEO & ENGAGEMENT
-- Migration: 20261205000001_video_platform_redesign_player_seo_tags.sql
-- Additive, idempotent migration (safe on fresh or existing databases)
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Ensure safe fallback category exists and fix ON DELETE SET DEFAULT on videos.category_slug
INSERT INTO public.video_categories (slug, name, description, icon) VALUES
('entertainment', '{"en": "Entertainment", "bn": "বিনোদন"}', '{"en": "Fun, music and entertainment clips", "bn": "মজা, গান ও বিনোদন"}', '🎵')
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE public.videos
  ALTER COLUMN category_slug SET DEFAULT 'entertainment';

-- 2. Extend public.videos with tags, Video SEO fields, Shorts flag, and cached real engagement counters
ALTER TABLE public.videos
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS seo_title VARCHAR(160),
  ADD COLUMN IF NOT EXISTS seo_meta_description VARCHAR(320),
  ADD COLUMN IF NOT EXISTS is_short BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS likes_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dislikes_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS comments_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_videos_tags_gin
  ON public.videos USING GIN (tags);

CREATE INDEX IF NOT EXISTS idx_videos_published_popular
  ON public.videos(status, visibility, view_count DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_videos_shorts
  ON public.videos(status, visibility, is_short, created_at DESC);

-- 3. Admin-Managed Video Tags Registry
CREATE TABLE IF NOT EXISTS public.video_tags (
  slug VARCHAR(64) PRIMARY KEY,
  name JSONB NOT NULL DEFAULT '{"en": "", "bn": ""}'::jsonb,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.video_tags (slug, name, created_by) VALUES
('desi', '{"en": "Desi", "bn": "দেশি"}', 'system'),
('bangla', '{"en": "Bangla", "bn": "বাংলা"}', 'system'),
('hd', '{"en": "HD", "bn": "এইচডি"}', 'system'),
('shorts', '{"en": "Shorts", "bn": "শর্টস"}', 'system'),
('vlog', '{"en": "Vlog", "bn": "ভ্লগ"}', 'system'),
('trending', '{"en": "Trending", "bn": "ট্রেন্ডিং"}', 'system')
ON CONFLICT (slug) DO NOTHING;

-- 4. Video Platform Settings (Player Toggles + Video Homepage SEO — strictly isolated from Community site)
CREATE TABLE IF NOT EXISTS public.video_platform_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  playback_speed_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  pip_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  keyboard_shortcuts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  double_tap_seek_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  auto_play_next BOOLEAN NOT NULL DEFAULT FALSE,
  hero_h1 TEXT NOT NULL DEFAULT 'Free Porn Videos & XXX Movies - Sex Videos Tube',
  hero_description TEXT NOT NULL DEFAULT 'Explore curated 18+ community uploads, trending HD clips, Shorts, and creator channels on ChatLustora Video Hub.',
  hero_cta_label TEXT NOT NULL DEFAULT 'Watch Now',
  seo_title TEXT NOT NULL DEFAULT 'Free Porn Videos & XXX Movies - Sex Videos Tube',
  seo_meta_description TEXT NOT NULL DEFAULT 'Watch Free Porn Videos & XXX Movies - Sex Videos Tube on ChatLustora Video Hub. Stream trending 18+ community clips, categories, shorts, and verified creator channels.',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.video_platform_settings (
  id,
  playback_speed_enabled,
  pip_enabled,
  keyboard_shortcuts_enabled,
  double_tap_seek_enabled,
  auto_play_next,
  hero_h1,
  hero_description,
  hero_cta_label,
  seo_title,
  seo_meta_description
) VALUES (
  1,
  TRUE,
  TRUE,
  TRUE,
  TRUE,
  FALSE,
  'Free Porn Videos & XXX Movies - Sex Videos Tube',
  'Explore curated 18+ community uploads, trending HD clips, Shorts, and creator channels on ChatLustora Video Hub.',
  'Watch Now',
  'Free Porn Videos & XXX Movies - Sex Videos Tube',
  'Watch Free Porn Videos & XXX Movies - Sex Videos Tube on ChatLustora Video Hub. Stream trending 18+ community clips, categories, shorts, and verified creator channels.'
)
ON CONFLICT (id) DO NOTHING;

-- 5. Real DB-Backed Engagement Tables (Zero Fake Counts)
CREATE TABLE IF NOT EXISTS public.video_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES public.videos(id) ON DELETE CASCADE,
  actor_key TEXT NOT NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  reaction VARCHAR(16) NOT NULL CHECK (reaction IN ('like', 'dislike')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (video_id, actor_key)
);

CREATE INDEX IF NOT EXISTS idx_video_reactions_video
  ON public.video_reactions(video_id, reaction);

CREATE TABLE IF NOT EXISTS public.video_favorites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES public.videos(id) ON DELETE CASCADE,
  actor_key TEXT NOT NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (video_id, actor_key)
);

CREATE INDEX IF NOT EXISTS idx_video_favorites_video
  ON public.video_favorites(video_id);

CREATE TABLE IF NOT EXISTS public.video_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES public.videos(id) ON DELETE CASCADE,
  author_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  author_guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE SET NULL,
  author_nickname VARCHAR(64) NOT NULL,
  author_avatar TEXT,
  body TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_video_comments_video_status
  ON public.video_comments(video_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.creator_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_key TEXT NOT NULL,
  creator_nickname VARCHAR(64) NOT NULL,
  subscriber_key TEXT NOT NULL,
  subscriber_user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  subscriber_guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (creator_key, subscriber_key)
);

CREATE INDEX IF NOT EXISTS idx_creator_subscriptions_creator
  ON public.creator_subscriptions(creator_key);

-- 6. RLS & Least-Privilege Grants
ALTER TABLE public.video_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.creator_subscriptions ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON TABLE public.video_tags TO authenticated, anon;
GRANT SELECT ON TABLE public.video_platform_settings TO authenticated, anon;
GRANT SELECT ON TABLE public.video_comments TO authenticated, anon;
GRANT ALL ON TABLE
  public.video_tags,
  public.video_platform_settings,
  public.video_reactions,
  public.video_favorites,
  public.video_comments,
  public.creator_subscriptions
TO service_role;

DROP POLICY IF EXISTS "public_read_video_tags" ON public.video_tags;
CREATE POLICY "public_read_video_tags" ON public.video_tags
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "public_read_video_platform_settings" ON public.video_platform_settings;
CREATE POLICY "public_read_video_platform_settings" ON public.video_platform_settings
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "public_read_published_video_comments" ON public.video_comments;
CREATE POLICY "public_read_published_video_comments" ON public.video_comments
  FOR SELECT USING (status = 'published');
