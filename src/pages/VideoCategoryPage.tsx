import React, { useState, useEffect } from 'react';
import { useRouter } from '../context/RouterContext';
import { VideoItem } from '../types';
import { Video, ArrowLeft, Play } from 'lucide-react';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

const FALLBACK_VIDEOS: VideoItem[] = [
  {
    id: 'vid-1',
    uploaderNickname: 'DhakaNights_99',
    title: 'Late night rooftop vibe in Dhaka - Exclusive Cam Session Replay',
    description: 'Enjoying the cool breeze and music with friends from the community!',
    categorySlug: 'live-streams',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=800&q=80',
    durationSeconds: 342,
    viewCount: 1540,
    status: 'published',
    isFeatured: true,
    isTrending: true,
    createdAt: new Date().toISOString(),
  },
  {
    id: 'vid-2',
    uploaderNickname: 'DesiBeauty_X',
    title: 'Traditional Desi Dance & Sangeet Moments 2026',
    description: 'Stunning cultural dance highlights from our member showcase.',
    categorySlug: 'bangla-vlog',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=800&q=80',
    durationSeconds: 512,
    viewCount: 2890,
    status: 'published',
    isFeatured: false,
    isTrending: true,
    createdAt: new Date().toISOString(),
  },
];

export const VideoCategoryPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const categorySlug = params?.categorySlug || 'all';
  const [videos, setVideos] = useState<VideoItem[]>(FALLBACK_VIDEOS);

  useEffect(() => {
    fetch(`/api/videos?category=${encodeURIComponent(categorySlug)}`)
      .then((res) => res.json())
      .then((data: any) => {
        if (data?.success && Array.isArray(data?.videos)) {
          setVideos(data.videos);
        }
      })
      .catch(() => {});
  }, [categorySlug]);

  const filtered = videos.filter(
    (v) => categorySlug === 'all' || v.categorySlug === categorySlug
  );

  return (
    <div className="min-h-screen bg-[#080D18] text-slate-100 pb-16">
      <div className="bg-[#0b1222] border-b border-slate-800 px-4 sm:px-6 lg:px-8 py-4">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <button
            onClick={() => navigate('/videos')}
            className="text-xs font-semibold text-slate-300 hover:text-white flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-rose-500" />
            <span>Back to Video Gallery</span>
          </button>
          <div className="text-xs text-rose-400 font-bold uppercase tracking-wider">
            Category: {categorySlug}
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
        <HorizontalVastVideoAd className="mb-8" />

        <div className="mb-6 flex items-center gap-2">
          <Video className="w-6 h-6 text-rose-500" />
          <h1 className="text-2xl font-bold text-white uppercase tracking-tight">
            {categorySlug} <span className="text-rose-500">Videos</span>
          </h1>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {filtered.map((video) => (
            <div
              key={video.id}
              onClick={() => navigate(`/videos/watch/${video.id}`)}
              className="bg-[#101828] border border-slate-800 hover:border-slate-700 rounded-2xl overflow-hidden shadow-lg group cursor-pointer flex flex-col"
            >
              <div className="relative aspect-video bg-black overflow-hidden">
                <img
                  src={video.thumbnailUrl}
                  alt={video.title}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <div className="absolute inset-0 bg-black/30 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                  <div className="w-12 h-12 rounded-full bg-rose-600 text-white flex items-center justify-center">
                    <Play className="w-5 h-5 ml-0.5 fill-white" />
                  </div>
                </div>
              </div>
              <div className="p-4 flex flex-col flex-1 justify-between">
                <div>
                  <span className="text-xs text-rose-400 font-semibold">{video.viewCount} views</span>
                  <h4 className="font-bold text-white text-sm line-clamp-2 mt-1">{video.title}</h4>
                </div>
                <div className="mt-4 pt-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                  <span>{video.uploaderNickname}</span>
                  <span>18+ Verified</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
