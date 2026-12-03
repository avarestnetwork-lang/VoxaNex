import React, { useState, useEffect } from 'react';
import { useRouter } from '../context/RouterContext';
import { VideoItem } from '../types';
import { Video, Search, ArrowLeft, Play } from 'lucide-react';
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
    createdAt: new Date().toISOString(),
  },
];

export const VideoSearchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const initialQuery = params?.q || '';
  const [query, setQuery] = useState<string>(initialQuery);
  const [videos, setVideos] = useState<VideoItem[]>(FALLBACK_VIDEOS);

  useEffect(() => {
    fetch(`/api/videos`)
      .then((res) => res.json())
      .then((data: any) => {
        if (data?.success && Array.isArray(data?.videos)) {
          setVideos(data.videos);
        }
      })
      .catch(() => {});
  }, []);

  const results = videos.filter(
    (v) =>
      !query ||
      v.title.toLowerCase().includes(query.toLowerCase()) ||
      v.description.toLowerCase().includes(query.toLowerCase()) ||
      v.uploaderNickname.toLowerCase().includes(query.toLowerCase())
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
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
        <HorizontalVastVideoAd className="mb-8" />

        <div className="mb-8">
          <div className="relative max-w-xl mx-auto">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search community videos..."
              className="w-full pl-12 pr-4 py-3 bg-[#101828] border border-slate-800 rounded-2xl text-base text-white placeholder-slate-500 focus:outline-none focus:border-rose-500 transition-colors shadow-lg"
            />
          </div>
        </div>

        <h3 className="text-lg font-bold text-white mb-6 flex items-center gap-2">
          <Video className="w-5 h-5 text-rose-500" />
          <span>Search Results for "{query}"</span>
          <span className="text-xs font-normal text-slate-400">({results.length})</span>
        </h3>

        {results.length === 0 ? (
          <div className="text-center py-20 bg-[#101828] border border-slate-800 rounded-2xl">
            <p className="text-slate-400 font-medium">No videos found matching "{query}".</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {results.map((video) => (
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
        )}
      </div>
    </div>
  );
};
