import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, Search, Tag as TagIcon, Video as VideoIcon, X } from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import type { VideoItem, VideoTag } from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { SEOHead } from '../components/common/SEOHead';

export const VideoSearchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const [query, setQuery] = useState<string>(params?.q || '');
  const [selectedTag, setSelectedTag] = useState<string>(params?.tag || '');
  const [availableTags, setAvailableTags] = useState<VideoTag[]>([]);
  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setQuery(params?.q || '');
    setSelectedTag(params?.tag || '');
  }, [params?.q, params?.tag]);

  useEffect(() => {
    videoPlatformService
      .listTags()
      .then((res) => {
        if (res.ok && res.data?.tags) setAvailableTags(res.data.tags);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      setLoading(true);
      setErrorMsg(null);
      const res = await videoPlatformService.listPublishedVideos({
        q: query.trim() || undefined,
        tag: selectedTag.trim() || undefined,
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
    }, 180);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, selectedTag]);

  return (
    <VideoDashboardShell
      activeNavId="videos"
      searchQuery={query}
      onSearchChange={(val) => setQuery(val)}
    >
      <SEOHead
        title={selectedTag ? `#${selectedTag} Videos` : query ? `Search: ${query}` : 'Search Videos'}
        canonicalPath={selectedTag ? `/videos/tag/${encodeURIComponent(selectedTag)}` : '/videos/search'}
        noindex={true}
        faviconHref="/video-favicon.svg"
      />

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
            placeholder="Search published videos by title, description, #tag, or creator..."
            className="w-full pl-11 pr-4 py-3 bg-[#111319] border border-[#242834] rounded-2xl text-sm text-white placeholder-[#6B7280] focus:outline-none focus:border-[#ED1670]"
          />
        </div>

        {/* Tag Filter Bar */}
        {(selectedTag || availableTags.length > 0) && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#9CA3B5]">
              <TagIcon className="w-3.5 h-3.5 text-[#ED1670]" />
              <span>Filter by Tag:</span>
            </span>
            {selectedTag && (
              <button
                type="button"
                onClick={() => {
                  setSelectedTag('');
                  navigate('/videos/search');
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#ED1670] text-white text-xs font-bold cursor-pointer"
              >
                <span>#{selectedTag}</span>
                <X className="w-3 h-3" />
              </button>
            )}
            {availableTags
              .filter((t) => t.slug !== selectedTag)
              .slice(0, 14)
              .map((tag) => (
                <button
                  key={tag.slug}
                  type="button"
                  onClick={() => {
                    setSelectedTag(tag.slug);
                    navigate(`/videos/tag/${encodeURIComponent(tag.slug)}`);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[#111319] hover:bg-[#ED1670]/20 border border-[#242834] hover:border-[#ED1670]/50 text-xs text-[#C5C9D6] cursor-pointer"
                >
                  #{tag.slug}
                </button>
              ))}
          </div>
        )}

        <h1 className="text-lg font-bold text-white flex items-center gap-2">
          <VideoIcon className="w-5 h-5 text-[#ED1670]" />
          <span>
            {selectedTag && query.trim()
              ? `#${selectedTag} · "${query.trim()}"`
              : selectedTag
              ? `Videos Tagged #${selectedTag}`
              : query.trim()
              ? `Search Results for "${query.trim()}"`
              : 'Search All Videos'}
          </span>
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
              {selectedTag
                ? `No published videos tagged #${selectedTag}.`
                : query.trim()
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
