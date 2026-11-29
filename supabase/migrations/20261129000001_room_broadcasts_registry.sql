-- =============================================================================
-- CHATLUSTORA — CROSS-SESSION DURABLE ROOM BROADCAST REGISTRY
-- Migration: 20261129000001_room_broadcasts_registry.sql
--
-- Replaces single-isolate Worker memory (workerRoomBroadcasts Map) with durable
-- PostgreSQL persistence + lease expiration for Cloudflare Calls SFU broadcasts.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.room_broadcasts (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    broadcaster_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    broadcaster_nickname TEXT NOT NULL,
    broadcaster_avatar TEXT NOT NULL DEFAULT '👤',
    sfu_session_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'connecting'
        CHECK (status IN ('connecting', 'live', 'reconnecting', 'ended')),
    published_tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
    source_type TEXT NOT NULL DEFAULT 'camera'
        CHECK (source_type IN ('camera', 'local_video')),
    video_file_name TEXT,
    is_looping BOOLEAN NOT NULL DEFAULT FALSE,
    viewer_count INTEGER NOT NULL DEFAULT 0 CHECK (viewer_count >= 0),
    started_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    ended_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_room_broadcasts_room_active
    ON public.room_broadcasts (room_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_room_broadcasts_broadcaster_active
    ON public.room_broadcasts (broadcaster_id, status);

CREATE INDEX IF NOT EXISTS idx_room_broadcasts_expires_at
    ON public.room_broadcasts (expires_at)
    WHERE status IN ('connecting', 'live', 'reconnecting');

ALTER TABLE public.room_broadcasts ENABLE ROW LEVEL SECURITY;

-- All reads and writes go through the Cloudflare Worker using SUPABASE_SERVICE_ROLE_KEY,
-- which enforces registered-user checks, broadcaster ownership checks, and 18+ adult room gates.
-- Do NOT grant anon/public direct SELECT so 18+ room broadcasts cannot bypass server-side gates.
REVOKE ALL ON TABLE public.room_broadcasts FROM anon;
REVOKE ALL ON TABLE public.room_broadcasts FROM authenticated;
GRANT ALL ON TABLE public.room_broadcasts TO service_role;
