import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, ShieldCheck, Users, Video as VideoIcon } from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import type { VideoItem } from '../types';
import {
  videoPlatformService,
  type VideoCreatorSummary,
} from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

export const CreatorProfilePage: React.FC = () => {
  const { navigate, params } = useRouter();
  const creatorSlug = params?.creatorSlug ? decodeURIComponent(params.creatorSlug) : '';

  const [creators, setCreators] = useState<VideoCreatorSummary[]>([]);
  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadCreatorData = async () => {
      setLoading(true);
      setErrorMsg(null);
      if (creatorSlug) {
        const vidRes = await videoPlatformService.listPublishedVideos({
          creator: creatorSlug,
          limit: 36,
        });
        if (!active) return;
        if (!vidRes.ok) {
          setErrorMsg(vidRes.error || 'Failed to load creator channel.');
          setVideos([]);
        } else {
          setVideos(vidRes.data?.videos || []);
        }
      } else {
        const crRes = await videoPlatformService.listCreators();
        if (!active) return;
        if (!crRes.ok) {
          setErrorMsg(crRes.error || 'Failed to load creators directory.');
          setCreators([]);
        } else {
          setCreators(crRes.data?.creators || []);
        }
      }
      setLoading(false);
    };

    loadCreatorData();
    return () => {
      active = false;
    };
  }, [creatorSlug]);

  const totalViews = videos.reduce((acc, v) => acc + (v.viewCount || 0), 0);

  return (
    <VideoDashboardShell activeNavId="creators">
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => navigate(creatorSlug ? '/videos/creator' : '/videos')}
            className="text-xs font-semibold text-[#C5C9D6] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-[#ED1670]" />
            <span>{creatorSlug ? 'All Creators' : 'Back to Video Hub'}</span>
          </button>
        </div>

        {errorMsg && (
          <div className="p-4 rounded-2xl bg-rose-950/35 border border-rose-800/60 text-rose-200 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {!creatorSlug ? (
          <>
            <HorizontalVastVideoAd />
            <div className="flex items-center justify-between">
              <h1 className="text-2xl font-bold text-white flex items-center gap-2">
                <Users className="w-6 h-6 text-[#ED1670]" />
                <span>Community Creators</span>
              </h1>
              <span className="text-xs text-[#8E93A4]">{creators.length} active</span>
            </div>

            {loading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {[1, 2, 3].map((n) => (
                  <div
                    key={n}
                    className="h-32 rounded-2xl bg-[#111319] border border-[#1E222D] animate-pulse"
                  />
                ))}
              </div>
            ) : creators.length === 0 ? (
              <div className="p-12 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-3">
                <Users className="w-10 h-10 text-[#6B7280] mx-auto" />
                <h3 className="text-base font-bold text-white">No Creators Published Yet</h3>
                <p className="text-xs text-[#8E93A4]">
                  Creators appear automatically once their uploaded videos are approved by Admin.
                </p>
                <button
                  type="button"
                  onClick={() => navigate('/videos/upload')}
                  className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer"
                >
                  Become the First Creator
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {creators.map((c) => (
                  <button
                    key={c.nickname}
                    type="button"
                    onClick={() => navigate(`/videos/creator/${encodeURIComponent(c.nickname)}`)}
                    className="p-5 rounded-2xl bg-[#111319] border border-[#1E222D] hover:border-[#ED1670]/70 text-left flex items-center gap-4 transition-all cursor-pointer"
                  >
                    <div className="w-12 h-12 rounded-full bg-[#241626] border border-[#ED1670]/50 text-[#FF5FA2] font-bold text-lg flex items-center justify-center shrink-0">
                      {c.nickname.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="font-bold text-white text-sm truncate">{c.nickname}</div>
                      <div className="text-xs text-[#8E93A4] mt-0.5 tabular-nums">
                        {c.videoCount} video{c.videoCount === 1 ? '' : 's'} · {c.totalViews} total views
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-6 sm:p-8 flex flex-col sm:flex-row items-center gap-6">
              <div className="w-20 h-20 rounded-full bg-[#241626] border-2 border-[#ED1670] flex items-center justify-center text-[#FF5FA2] font-bold text-2xl shrink-0">
                {creatorSlug.charAt(0).toUpperCase()}
              </div>
              <div className="text-center sm:text-left flex-1">
                <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2.5 mb-1">
                  <h1 className="text-2xl font-bold text-white">{creatorSlug}</h1>
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-emerald-950/60 border border-emerald-800/50 text-emerald-300 text-[11px] font-semibold">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Verified Uploader</span>
                  </span>
                </div>
                <p className="text-xs text-[#8E93A4]">
                  ChatLustora community creator channel
                </p>
                <div className="mt-4 flex items-center justify-center sm:justify-start gap-6 text-xs text-[#C5C9D6] tabular-nums">
                  <div>
                    <span className="font-bold text-white">{videos.length}</span> Published Videos
                  </div>
                  <div>
                    <span className="font-bold text-white">{totalViews}</span> Total Views
                  </div>
                </div>
              </div>
            </div>

            <HorizontalVastVideoAd />

            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <VideoIcon className="w-5 h-5 text-[#ED1670]" />
              <span>Published Videos by {creatorSlug}</span>
            </h2>

            {loading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {[1, 2, 3].map((n) => (
                  <div
                    key={n}
                    className="aspect-video rounded-2xl bg-[#111319] border border-[#1E222D] animate-pulse"
                  />
                ))}
              </div>
            ) : videos.length === 0 ? (
              <div className="p-10 rounded-2xl bg-[#111319] border border-[#1E222D] text-center text-xs text-[#8E93A4]">
                No published videos found for creator {creatorSlug}.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {videos.map((v) => (
                  <VideoCard key={v.id} video={v} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </VideoDashboardShell>
  );
};
