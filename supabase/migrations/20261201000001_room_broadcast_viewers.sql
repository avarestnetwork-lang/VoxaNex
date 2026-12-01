-- =============================================================================
-- CHATLUSTORA — DURABLE REAL-TIME BROADCAST VIEWER LEASES
-- Migration: 20261201000001_room_broadcast_viewers.sql
--
-- Tracks unique active viewers (authenticated members and revocable guests)
-- per live broadcast session with bounded heartbeat leases (~45s TTL).
-- All reads/writes occur exclusively via Cloudflare Worker service_role.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.room_broadcast_viewers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    broadcast_id TEXT NOT NULL REFERENCES public.room_broadcasts(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    viewer_key TEXT NOT NULL,
    viewer_instance_id UUID NOT NULL,
    viewer_type TEXT NOT NULL CHECK (viewer_type IN ('member', 'guest')),
    user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
    guest_session_id UUID REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ NOT NULL,
    left_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT uq_room_broadcast_viewer_instance UNIQUE (broadcast_id, viewer_key, viewer_instance_id),
    CONSTRAINT chk_room_broadcast_viewer_identity CHECK (
        (viewer_type = 'member' AND user_id IS NOT NULL AND guest_session_id IS NULL) OR
        (viewer_type = 'guest' AND user_id IS NULL AND guest_session_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_room_broadcast_viewers_active
    ON public.room_broadcast_viewers (broadcast_id, room_id, expires_at DESC)
    WHERE left_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_room_broadcast_viewers_viewer_active
    ON public.room_broadcast_viewers (viewer_key, viewer_instance_id, broadcast_id)
    WHERE left_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_room_broadcast_viewers_expires
    ON public.room_broadcast_viewers (expires_at)
    WHERE left_at IS NULL;

ALTER TABLE public.room_broadcast_viewers ENABLE ROW LEVEL SECURITY;

-- Enforce deny-all direct client access; Cloudflare Worker accesses this table
-- strictly server-side using SUPABASE_SERVICE_ROLE_KEY after verifying auth,
-- 18+ adult room gates, and non-broadcaster viewer eligibility.
DROP POLICY IF EXISTS "Deny direct client access to room_broadcast_viewers"
    ON public.room_broadcast_viewers;
CREATE POLICY "Deny direct client access to room_broadcast_viewers"
    ON public.room_broadcast_viewers
    FOR ALL
    TO anon, authenticated
    USING (false)
    WITH CHECK (false);

REVOKE ALL ON TABLE public.room_broadcast_viewers FROM anon;
REVOKE ALL ON TABLE public.room_broadcast_viewers FROM authenticated;
GRANT ALL ON TABLE public.room_broadcast_viewers TO service_role;
