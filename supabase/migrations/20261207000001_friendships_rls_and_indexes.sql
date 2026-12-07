-- ChatLustora / VoxaNex — Friendships Indexes & Least-Privilege RLS Policies
-- Idempotent migration prepared for Supabase PostgreSQL (public.friendships).
-- Note: Do NOT execute automatically against production without maintenance approval.

CREATE INDEX IF NOT EXISTS idx_friendships_user_status
  ON public.friendships(user_id, status);

CREATE INDEX IF NOT EXISTS idx_friendships_friend_status
  ON public.friendships(friend_id, status);

ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own friendships" ON public.friendships;
CREATE POLICY "Users can view their own friendships"
  ON public.friendships
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR auth.uid() = friend_id);

DROP POLICY IF EXISTS "Users can send pending friend requests" ON public.friendships;
CREATE POLICY "Users can send pending friend requests"
  ON public.friendships
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND user_id <> friend_id
    AND status = 'pending'
  );

DROP POLICY IF EXISTS "Recipients can respond to incoming friend requests" ON public.friendships;
CREATE POLICY "Recipients can respond to incoming friend requests"
  ON public.friendships
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = friend_id AND status = 'pending')
  WITH CHECK (auth.uid() = friend_id AND status IN ('accepted', 'rejected'));

DROP POLICY IF EXISTS "Participants can cancel pending or remove accepted friendships" ON public.friendships;
CREATE POLICY "Participants can cancel pending or remove accepted friendships"
  ON public.friendships
  FOR DELETE
  TO authenticated
  USING (
    (auth.uid() = user_id AND status = 'pending')
    OR ((auth.uid() = user_id OR auth.uid() = friend_id) AND status = 'accepted')
  );
