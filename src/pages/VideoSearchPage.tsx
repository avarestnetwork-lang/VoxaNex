import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, Search, Video as VideoIcon } from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import type { VideoItem } from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

export const VideoSearchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const [query, setQuery] = useState<string>(params?.q || '');
  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setQuery(params?.q || '');
  }, [params?.q]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      setLoading(true);
      setErrorMsg(null);
      const res = await videoPlatformService.listPublishedVideos({
        q: query.trim() || undefined,
        limit: 36,
      });
      if (!active) return;
      if (!res.ok) {
        setErrorMsg(res.error || 'Search failed.');
        setVideos([]);
      } else {
        setVideos(res.data?.videos || []);
      }
      setLoading(false);
    }, 200);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);

  return (
    <VideoDashboardShell
      activeNavId="videos"
      searchQuery={query}
      onSearchChange={(val) => setQuery(val)}
    >
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => navigate('/videos')}
            className="text-xs font-semibold text-[#C5C9D6] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-[#ED1670]" />
            <span>Back to Video Hub</span>
          </button>
        </div>

        <HorizontalVastVideoAd />

        <div className="relative max-w-xl">
          <Search className="w-4 h-4 text-[#717688] absolute left-4 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search published videos by title, description, or creator..."
            className="w-full pl-11 pr-4 py-3 bg-[#111319] border border-[#242834] rounded-2xl text-sm text-white placeholder-[#6B7280] focus:outline-none focus:border-[#ED1670]"
          />
        </div>

        <h1 className="text-lg font-bold text-white flex items-center gap-2">
          <VideoIcon className="w-5 h-5 text-[#ED1670]" />
          <span>{query.trim() ? `Search Results for "${query.trim()}"` : 'Search All Videos'}</span>
          <span className="text-xs font-normal text-[#8E93A4]">({videos.length})</span>
        </h1>

        {errorMsg && (
          <div className="p-4 rounded-2xl bg-rose-950/35 border border-rose-800/60 text-rose-200 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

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
          <div className="p-12 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-2">
            <p className="text-sm font-semibold text-white">
              {query.trim()
                ? `No published videos found matching "${query.trim()}".`
                : 'No published videos available yet.'}
            </p>
            <p className="text-xs text-[#8E93A4]">Try a different keyword or browse categories.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {videos.map((v) => (
              <VideoCard key={v.id} video={v} />
            ))}
          </div>
        )}
      </div>
    </VideoDashboardShell>
  );
};
