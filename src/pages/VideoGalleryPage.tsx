import React, { useState, useEffect } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { VideoItem, VideoCategory } from '../types';
import { Video, Flame, Sparkles, Upload, Search, Play, ShieldAlert, Filter } from 'lucide-react';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

const FALLBACK_CATEGORIES: VideoCategory[] = [
  { slug: 'all', name: { en: 'All Videos', bn: 'সব ভিডিও' }, description: { en: 'All public community videos', bn: 'সকল পাবলিক কমিউনিটি ভিডিও' } },
  { slug: 'trending', name: { en: 'Trending', bn: 'ট্রেন্ডিং' }, description: { en: 'Most popular community clips', bn: 'সবচেয়ে জনপ্রিয় ক্লিপসমূহ' } },
  { slug: 'live-streams', name: { en: 'Live & Cam Replays', bn: 'লাইভ ও ক্যাম রিপ্লে' }, description: { en: 'Replays from public cam rooms', bn: 'পাবলিক ক্যাম রুমের রিপ্লে' } },
  { slug: 'bangla-vlog', name: { en: 'Bangla Vlogs', bn: 'বাংলা ভ্লগ' }, description: { en: 'Desi and Bangla vlogs', bn: 'দেশি ও বাংলা ভ্লগ' } },
  { slug: 'entertainment', name: { en: 'Entertainment', bn: 'বিনোদন' }, description: { en: 'Fun clips and comedy', bn: 'মজার ক্লিপ ও কমেডি' } },
];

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
  {
    id: 'vid-3',
    uploaderNickname: 'KolkataVibes',
    title: 'Street Food & Nightlife Tour in Park Street',
    description: 'Exploring the vibrant night scene and culinary delights.',
    categorySlug: 'entertainment',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=800&q=80',
    durationSeconds: 420,
    viewCount: 920,
    status: 'published',
    isFeatured: false,
    isTrending: false,
    createdAt: new Date().toISOString(),
  },
];

export const VideoGalleryPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const { language } = useLanguage();
  const [selectedCategory, setSelectedCategory] = useState<string>(params?.categorySlug || 'all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [videos, setVideos] = useState<VideoItem[]>(FALLBACK_VIDEOS);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  useEffect(() => {
    // Fetch videos from worker api if available, otherwise fallback
    let isMounted = true;
    setIsLoading(true);
    fetch('/api/videos')
      .then((res) => res.json())
      .then((data: any) => {
        if (isMounted && data?.success && Array.isArray(data?.videos) && data.videos.length > 0) {
          setVideos(data.videos);
        }
      })
      .catch(() => {
        // Keep fallback
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });
    return () => {
      isMounted = false;
    };
  }, []);

  const filteredVideos = videos.filter((v) => {
    const matchesCat =
      selectedCategory === 'all' ||
      (selectedCategory === 'trending' && v.isTrending) ||
      v.categorySlug === selectedCategory;
    const matchesSearch =
      !searchQuery ||
      v.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      v.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
      v.uploaderNickname.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesCat && matchesSearch;
  });

  const featuredVideo = videos.find((v) => v.isFeatured) || videos[0];

  return (
    <div className="min-h-screen bg-[#080D18] text-slate-100 pb-16">
      {/* Hero Banner Header */}
      <div className="relative overflow-hidden bg-gradient-to-b from-[#121c33] via-[#0b1222] to-[#080D18] border-b border-slate-800 py-12 px-4 sm:px-6 lg:px-8">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(236,72,153,0.15),transparent_50%)]" />
        <div className="max-w-7xl mx-auto relative z-10 flex flex-col md:flex-row items-center justify-between gap-6">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-rose-950/60 border border-rose-800/60 text-rose-400 text-xs font-semibold mb-3">
              <Sparkles className="w-3.5 h-3.5" />
              <span>ChatLustora 18+ Video & Cam Replays</span>
            </div>
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white">
              Community <span className="text-rose-500">Video Platform</span>
            </h1>
            <p className="mt-2 text-sm sm:text-base text-slate-300 max-w-2xl">
              Watch exclusive member vlogs, live stream replays, and adult cam moments. VAST verified ad-supported platform with strict 18+ age verification.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate('/videos/upload')}
              className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-rose-600 to-pink-600 hover:from-rose-500 hover:to-pink-500 text-white font-bold text-sm shadow-lg shadow-rose-900/30 flex items-center gap-2 transition-all cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span>Upload Video</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Container */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
        {/* VAST Ad Banner Integration */}
        <HorizontalVastVideoAd className="mb-8" />

        {/* Search & Category Filter Bar */}
        <div className="flex flex-col md:flex-row items-center justify-between gap-4 mb-8">
          {/* Categories */}
          <div className="flex items-center gap-2 overflow-x-auto w-full md:w-auto pb-2 md:pb-0 scrollbar-none">
            {FALLBACK_CATEGORIES.map((cat) => (
              <button
                key={cat.slug}
                onClick={() => setSelectedCategory(cat.slug)}
                className={`px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold whitespace-nowrap transition-all cursor-pointer ${
                  selectedCategory === cat.slug
                    ? 'bg-rose-600 text-white shadow-md shadow-rose-900/40'
                    : 'bg-[#121c2e] text-slate-300 hover:bg-[#1a2742] border border-slate-800'
                }`}
              >
                {cat.name[language] || cat.name.en}
              </button>
            ))}
          </div>

          {/* Search Bar */}
          <div className="relative w-full md:w-72">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search videos or creators..."
              className="w-full pl-9 pr-4 py-2 bg-[#101828] border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-rose-500 transition-colors"
            />
          </div>
        </div>

        {/* Featured Video Hero Card (if on 'all' or 'trending') */}
        {selectedCategory === 'all' && featuredVideo && !searchQuery && (
          <div className="mb-12 bg-[#101828] border border-slate-800 rounded-2xl overflow-hidden shadow-2xl grid grid-cols-1 lg:grid-cols-12">
            <div className="lg:col-span-7 relative aspect-video bg-black flex items-center justify-center group">
              <img
                src={featuredVideo.thumbnailUrl}
                alt={featuredVideo.title}
                className="w-full h-full object-cover opacity-90 group-hover:scale-105 transition-transform duration-500"
              />
              <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                <button
                  onClick={() => navigate(`/videos/watch/${featuredVideo.id}`)}
                  className="w-16 h-16 rounded-full bg-rose-600/90 hover:bg-rose-600 text-white flex items-center justify-center shadow-xl shadow-rose-900/50 transition-transform group-hover:scale-110 cursor-pointer"
                >
                  <Play className="w-7 h-7 ml-1 fill-white" />
                </button>
              </div>
              <div className="absolute top-3 left-3 px-3 py-1 rounded-lg bg-rose-600 text-white text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5" />
                <span>Featured</span>
              </div>
            </div>
            <div className="lg:col-span-5 p-6 sm:p-8 flex flex-col justify-between">
              <div>
                <div className="flex items-center gap-2 text-xs text-rose-400 font-semibold mb-2">
                  <span>{featuredVideo.categorySlug.toUpperCase()}</span>
                  <span>•</span>
                  <span>{featuredVideo.viewCount} views</span>
                </div>
                <h2 className="text-xl sm:text-2xl font-bold text-white mb-3 line-clamp-2">
                  {featuredVideo.title}
                </h2>
                <p className="text-sm text-slate-300 line-clamp-3 mb-6">
                  {featuredVideo.description}
                </p>
              </div>
              <div className="flex items-center justify-between pt-4 border-t border-slate-800">
                <button
                  onClick={() => navigate(`/videos/creator/${featuredVideo.uploaderNickname}`)}
                  className="text-xs font-semibold text-slate-300 hover:text-white flex items-center gap-2 cursor-pointer"
                >
                  <div className="w-7 h-7 rounded-full bg-rose-950 border border-rose-800 flex items-center justify-center text-rose-300 font-bold">
                    {featuredVideo.uploaderNickname.charAt(0).toUpperCase()}
                  </div>
                  <span>{featuredVideo.uploaderNickname}</span>
                </button>
                <button
                  onClick={() => navigate(`/videos/watch/${featuredVideo.id}`)}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-colors cursor-pointer"
                >
                  Watch Now
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Video Grid */}
        <div className="mb-6 flex items-center justify-between">
          <h3 className="text-lg font-bold text-white flex items-center gap-2">
            <Video className="w-5 h-5 text-rose-500" />
            <span>{selectedCategory === 'all' ? 'All Community Videos' : `${selectedCategory} Videos`}</span>
            <span className="text-xs font-normal text-slate-400">({filteredVideos.length})</span>
          </h3>
        </div>

        {filteredVideos.length === 0 ? (
          <div className="text-center py-20 bg-[#101828] border border-slate-800 rounded-2xl">
            <ShieldAlert className="w-12 h-12 text-slate-500 mx-auto mb-3" />
            <p className="text-slate-300 font-medium">No videos found matching your criteria.</p>
            <button
              onClick={() => {
                setSelectedCategory('all');
                setSearchQuery('');
              }}
              className="mt-4 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-colors cursor-pointer"
            >
              Reset Filters
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {filteredVideos.map((video) => (
              <div
                key={video.id}
                onClick={() => navigate(`/videos/watch/${video.id}`)}
                className="bg-[#101828] border border-slate-800 hover:border-slate-700 rounded-2xl overflow-hidden shadow-lg hover:shadow-2xl transition-all group cursor-pointer flex flex-col"
              >
                <div className="relative aspect-video bg-black overflow-hidden">
                  <img
                    src={video.thumbnailUrl}
                    alt={video.title}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                  />
                  <div className="absolute inset-0 bg-black/30 group-hover:bg-black/10 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100">
                    <div className="w-12 h-12 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-lg">
                      <Play className="w-5 h-5 ml-0.5 fill-white" />
                    </div>
                  </div>
                  {video.durationSeconds && (
                    <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/70 text-[10px] font-mono text-white">
                      {Math.floor(video.durationSeconds / 60)}:
                      {String(video.durationSeconds % 60).padStart(2, '0')}
                    </div>
                  )}
                  {video.isTrending && (
                    <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-amber-600 text-[10px] font-bold text-white uppercase tracking-wider">
                      Trending
                    </div>
                  )}
                </div>

                <div className="p-4 flex flex-col flex-1 justify-between">
                  <div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5">
                      <span className="text-rose-400 font-semibold">{video.categorySlug}</span>
                      <span>{video.viewCount} views</span>
                    </div>
                    <h4 className="font-bold text-white text-sm line-clamp-2 group-hover:text-rose-400 transition-colors">
                      {video.title}
                    </h4>
                  </div>
                  <div className="mt-4 pt-3 border-t border-slate-800/80 flex items-center justify-between">
                    <span className="text-xs text-slate-300 truncate max-w-[180px]">
                      {video.uploaderNickname}
                    </span>
                    <span className="text-[10px] text-slate-500">18+ Verified</span>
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
