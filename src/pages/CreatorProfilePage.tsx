import React, { useState, useEffect } from 'react';
import { useRouter } from '../context/RouterContext';
import { VideoItem } from '../types';
import { Video, ArrowLeft, ShieldCheck, Play, Sparkles } from 'lucide-react';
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
];

export const CreatorProfilePage: React.FC = () => {
  const { navigate, params } = useRouter();
  const creatorSlug = params?.creatorSlug || 'DhakaNights_99';
  const [videos, setVideos] = useState<VideoItem[]>(FALLBACK_VIDEOS);

  useEffect(() => {
    fetch('/api/videos')
      .then((res) => res.json())
      .then((data: any) => {
        if (data?.success && Array.isArray(data?.videos)) {
          setVideos(data.videos);
        }
      })
      .catch(() => {});
  }, []);

  const creatorVideos = videos.filter(
    (v) => v.uploaderNickname.toLowerCase() === creatorSlug.toLowerCase()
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
        {/* Creator Header Card */}
        <div className="bg-[#101828] border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl mb-8 flex flex-col sm:flex-row items-center gap-6">
          <div className="w-24 h-24 rounded-full bg-rose-950 border-2 border-rose-800 flex items-center justify-center text-rose-300 font-bold text-3xl shrink-0 shadow-lg shadow-rose-950/50">
            {creatorSlug.charAt(0).toUpperCase()}
          </div>
          <div className="text-center sm:text-left flex-1">
            <div className="flex items-center justify-center sm:justify-start gap-2 mb-1">
              <h1 className="text-2xl font-bold text-white">{creatorSlug}</h1>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-rose-950/80 border border-rose-800 text-rose-400 text-[10px] font-semibold">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Verified Creator</span>
              </span>
            </div>
            <p className="text-xs text-slate-400 max-w-xl">
              Official ChatLustora community creator sharing live cam highlights, vlogs, and entertainment clips.
            </p>
            <div className="mt-4 flex items-center justify-center sm:justify-start gap-6 text-xs text-slate-300">
              <div>
                <span className="font-bold text-white">{creatorVideos.length || 1}</span> Videos Published
              </div>
              <div>
                <span className="font-bold text-white">4.8k</span> Total Views
              </div>
              <div className="flex items-center gap-1 text-rose-400">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Active Member</span>
              </div>
            </div>
          </div>
        </div>

        <HorizontalVastVideoAd className="mb-8" />

        <h3 className="text-lg font-bold text-white mb-6 flex items-center gap-2">
          <Video className="w-5 h-5 text-rose-500" />
          <span>Videos by {creatorSlug}</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {(creatorVideos.length > 0 ? creatorVideos : FALLBACK_VIDEOS).map((video) => (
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
                  <span>{video.categorySlug}</span>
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
