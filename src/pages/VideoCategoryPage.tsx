import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, Video as VideoIcon } from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import type { VideoCategory, VideoItem } from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

export const VideoCategoryPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const categorySlug = params?.categorySlug || 'all';

  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [categories, setCategories] = useState<VideoCategory[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadCategory = async () => {
      setLoading(true);
      setErrorMsg(null);
      const [vidRes, catRes] = await Promise.all([
        videoPlatformService.listPublishedVideos({
          category: categorySlug,
          sort: categorySlug === 'trending' ? 'trending' : 'latest',
          limit: 36,
        }),
        videoPlatformService.listCategories(),
      ]);
      if (!active) return;

      if (!vidRes.ok) {
        setErrorMsg(vidRes.error || 'Failed to load videos for this category.');
        setVideos([]);
      } else {
        setVideos(vidRes.data?.videos || []);
      }
      if (catRes.ok && catRes.data?.categories) {
        setCategories(catRes.data.categories);
      }
      setLoading(false);
    };

    loadCategory();
    return () => {
      active = false;
    };
  }, [categorySlug]);

  const activeCategory = categories.find((c) => c.slug === categorySlug);
  const activeNavId =
    categorySlug === 'trending'
      ? 'trending'
      : categorySlug === 'live-streams'
      ? 'live'
      : categorySlug === 'all'
      ? 'videos'
      : 'categories';

  return (
    <VideoDashboardShell activeNavId={activeNavId}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => navigate('/videos')}
            className="text-xs font-semibold text-[#C5C9D6] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-[#ED1670]" />
            <span>Back to Video Hub</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => navigate('/videos/category/all')}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer ${
                categorySlug === 'all'
                  ? 'bg-[#ED1670] text-white'
                  : 'bg-[#171921] text-[#C5C9D6] border border-[#242834]'
              }`}
            >
              All Videos
            </button>
            {categories.map((c) => (
              <button
                key={c.slug}
                type="button"
                onClick={() => navigate(`/videos/category/${encodeURIComponent(c.slug)}`)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer ${
                  categorySlug === c.slug
                    ? 'bg-[#ED1670] text-white'
                    : 'bg-[#171921] text-[#C5C9D6] border border-[#242834]'
                }`}
              >
                {c.name.en}
              </button>
            ))}
          </div>
        </div>

        <HorizontalVastVideoAd />

        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-white flex items-center gap-2">
              <VideoIcon className="w-6 h-6 text-[#ED1670]" />
              <span>
                {categorySlug === 'all'
                  ? 'All Published Videos'
                  : activeCategory?.name?.en || categorySlug}
              </span>
            </h1>
            {activeCategory?.description?.en && (
              <p className="text-xs text-[#8E93A4] mt-1">{activeCategory.description.en}</p>
            )}
          </div>
          <span className="text-xs text-[#8E93A4] tabular-nums">{videos.length} videos</span>
        </div>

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
          <div className="p-12 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-3">
            <VideoIcon className="w-10 h-10 text-[#6B7280] mx-auto" />
            <h3 className="text-base font-bold text-white">No Published Videos Found</h3>
            <p className="text-xs text-[#8E93A4]">
              There are currently no approved videos in this category.
            </p>
            <button
              type="button"
              onClick={() => navigate('/videos/upload')}
              className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer"
            >
              Upload Video
            </button>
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
