-- =============================================================================
-- CHATLUSTORA — PHASE 1: VIDEO PLATFORM & VAST ADS SCHEMA
-- Migration: 20261203000002_phase1_video_platform_schema.sql
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS public.video_categories (
    slug VARCHAR(64) PRIMARY KEY,
    name JSONB NOT NULL DEFAULT '{"en": "General", "bn": "সাধারণ"}'::jsonb,
    description JSONB NOT NULL DEFAULT '{"en": "General Videos", "bn": "সাধারণ ভিডিও"}'::jsonb,
    icon VARCHAR(64) DEFAULT '🎬',
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.video_categories (slug, name, description, icon) VALUES
('trending', '{"en": "Trending", "bn": "ট্রেন্ডিং"}', '{"en": "Trending videos on ChatLustora", "bn": "চ্যাটলুস্টোরার ট্রেন্ডিং ভিডিও"}', '🔥'),
('entertainment', '{"en": "Entertainment", "bn": "বিনোদন"}', '{"en": "Fun, music and entertainment", "bn": "মজা, গান ও বিনোদন"}', '🎵'),
('lifestyle', '{"en": "Lifestyle & Vlogs", "bn": "লাইফস্টাইল ও ভ্লগ"}', '{"en": "Daily vlogs and lifestyle", "bn": "দৈনিক ভ্লগ ও জীবনধারা"}', '🌴'),
('deshi-culture', '{"en": "Deshi Culture", "bn": "দেশি সংস্কৃতি"}', '{"en": "Bangla and Desi cultural moments", "bn": "বাংলা ও দেশি সাংস্কৃতিক মুহূর্ত"}', '🇧🇩'),
('gaming', '{"en": "Gaming", "bn": "গেমিং"}', '{"en": "Game clips and highlights", "bn": "গেম ক্লিপ ও হাইলাইটস"}', '🎮')
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.videos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    uploader_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    uploader_guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE SET NULL,
    title VARCHAR(128) NOT NULL,
    description TEXT NOT NULL,
    category_slug VARCHAR(64) REFERENCES public.video_categories(slug) ON DELETE SET DEFAULT,
    video_url TEXT NOT NULL,
    thumbnail_url TEXT NOT NULL,
    duration_seconds INTEGER DEFAULT 0,
    view_count INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL DEFAULT 'pending_review',
    is_featured BOOLEAN NOT NULL DEFAULT FALSE,
    is_trending BOOLEAN NOT NULL DEFAULT FALSE,
    uploader_attestation_accepted BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_videos_status ON public.videos(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_category ON public.videos(category_slug);
CREATE INDEX IF NOT EXISTS idx_videos_trending ON public.videos(is_trending, view_count DESC);
CREATE INDEX IF NOT EXISTS idx_videos_featured ON public.videos(is_featured);

CREATE TABLE IF NOT EXISTS public.video_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    video_id UUID REFERENCES public.videos(id) ON DELETE CASCADE,
    reporter_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    reporter_guest_id UUID REFERENCES public.guest_sessions(id) ON DELETE SET NULL,
    reason VARCHAR(64) NOT NULL,
    details TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'received',
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE TABLE IF NOT EXISTS public.video_ad_settings (
    id INTEGER PRIMARY KEY DEFAULT 1,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    vast_url TEXT NOT NULL DEFAULT 'https://syndication.exoclick.com/ads-vast.php?id=0',
    pre_roll_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    mid_roll_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    mid_roll_delay_seconds INTEGER NOT NULL DEFAULT 120,
    post_roll_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    skip_seconds INTEGER NOT NULL DEFAULT 5,
    frequency VARCHAR(32) NOT NULL DEFAULT 'every_video',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.video_ad_settings (id, enabled, vast_url, pre_roll_enabled)
VALUES (1, true, 'https://syndication.exoclick.com/ads-vast.php?id=0', true)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.video_ad_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    video_id UUID REFERENCES public.videos(id) ON DELETE SET NULL,
    event_type VARCHAR(32) NOT NULL,
    user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.video_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_ad_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.video_ad_events ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON TABLE public.video_categories TO authenticated, anon;
GRANT SELECT ON TABLE public.videos TO authenticated, anon;
GRANT INSERT, SELECT ON TABLE public.video_reports TO authenticated;
GRANT SELECT ON TABLE public.video_ad_settings TO authenticated, anon;
GRANT INSERT ON TABLE public.video_ad_events TO authenticated, anon;
GRANT ALL ON TABLE public.video_categories, public.videos, public.video_reports, public.video_ad_settings, public.video_ad_events TO service_role;
