import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Crown,
  Flame,
  FolderOpen,
  Play,
  ShieldCheck,
  Upload,
  Users,
  Video as VideoIcon,
} from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import type { VideoCategory, VideoItem } from '../types';
import {
  videoPlatformService,
  type VideoCreatorSummary,
} from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

import heroBannerImg from '../assets/images/video_hero_banner_1796394819639.jpg';
import catLiveCamImg from '../assets/images/category_live_cam_1796394819477.jpg';
import catDeshiCultureImg from '../assets/images/category_deshi_culture_1796394819279.jpg';
import catEntertainmentImg from '../assets/images/category_entertainment_1796394819912.jpg';
import catLifestyleImg from '../assets/images/category_vlog_lifestyle_1796394820709.jpg';

const CATEGORY_ARTWORK: Record<string, string> = {
  'live-streams': catLiveCamImg,
  'deshi-culture': catDeshiCultureImg,
  entertainment: catEntertainmentImg,
  lifestyle: catLifestyleImg,
  'bangla-vlog': catDeshiCultureImg,
  trending: heroBannerImg,
  gaming: catEntertainmentImg,
};

export const VideoGalleryPage: React.FC = () => {
  const { navigate } = useRouter();
  const { language } = useLanguage();
  const { user, hasActiveSession, is18Verified, ageDeclarationAccepted, confirmAgeDeclaration } = useAuth();
  const isTrusted18Verified = Boolean(is18Verified || user?.is18Verified);
  const hasAdultDeclaration = Boolean(
    isTrusted18Verified || ageDeclarationAccepted || user?.ageDeclarationAccepted
  );

  const [trendingVideos, setTrendingVideos] = useState<VideoItem[]>([]);
  const [latestVideos, setLatestVideos] = useState<VideoItem[]>([]);
  const [categories, setCategories] = useState<VideoCategory[]>([]);
  const [creators, setCreators] = useState<VideoCreatorSummary[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ageNoticeMessage, setAgeNoticeMessage] = useState<string | null>(null);

  const feedSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    const loadDashboard = async () => {
      setIsLoading(true);
      setLoadError(null);
      const [trendRes, latestRes, catRes, creatorRes] = await Promise.all([
        videoPlatformService.listPublishedVideos({ sort: 'trending', limit: 6 }),
        videoPlatformService.listPublishedVideos({ sort: 'latest', limit: 12 }),
        videoPlatformService.listCategories(),
        videoPlatformService.listCreators(),
      ]);
      if (!active) return;

      if (!latestRes.ok && !trendRes.ok) {
        setLoadError(latestRes.error || trendRes.error || 'Unable to load community videos.');
      } else {
        setTrendingVideos(trendRes.data?.videos || []);
        setLatestVideos(latestRes.data?.videos || []);
      }

      if (catRes.ok && catRes.data?.categories) {
        setCategories(catRes.data.categories);
      }
      if (creatorRes.ok && creatorRes.data?.creators) {
        setCreators(creatorRes.data.creators);
      }
      setIsLoading(false);
    };

    loadDashboard();
    return () => {
      active = false;
    };
  }, []);

  const handleAgeAssuranceClick = async () => {
    if (!hasActiveSession) {
      navigate('/user/guest-entry');
      return;
    }
    if (hasAdultDeclaration) {
      setAgeNoticeMessage(
        isTrusted18Verified
          ? 'Your account already holds 18+ verified access.'
          : 'Your active session already has 18+ age confirmation enabled.'
      );
      return;
    }
    if (confirmAgeDeclaration) {
      const res = await confirmAgeDeclaration(true);
      setAgeNoticeMessage(
        res.success
          ? '18+ age declaration confirmed for this session.'
          : res.error || 'Unable to confirm 18+ status right now.'
      );
      return;
    }
    setAgeNoticeMessage('Unable to confirm 18+ status right now.');
  };

  const rightSidebar = (
    <>
      {/* Top Creators Panel */}
      <section className="bg-[#111319] border border-[#1F222C] rounded-2xl p-4">
        <div className="flex items-center justify-between mb-3.5">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Users className="w-4 h-4 text-[#ED1670]" />
            <span>{language === 'bn' ? 'শীর্ষ ক্রিয়েটর' : 'Top Creators'}</span>
          </h3>
          <button
            type="button"
            onClick={() => navigate('/videos/creator')}
            className="text-[11px] font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
          >
            View all
          </button>
        </div>

        {creators.length === 0 ? (
          <div className="py-5 text-center text-xs text-[#8E93A4]">
            No published creator profiles yet.
          </div>
        ) : (
          <div className="space-y-3">
            {creators.slice(0, 5).map((creator) => (
              <div
                key={creator.nickname}
                onClick={() => navigate(`/videos/creator/${encodeURIComponent(creator.nickname)}`)}
                className="flex items-center justify-between gap-2.5 p-2 rounded-xl hover:bg-[#171A23] transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-full bg-[#241626] border border-[#ED1670]/40 text-[#FF5FA2] text-xs font-bold flex items-center justify-center shrink-0">
                    {creator.nickname.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white truncate">
                      {creator.nickname}
                    </div>
                    <div className="text-[10px] text-[#8E93A4] tabular-nums">
                      {creator.videoCount} video{creator.videoCount === 1 ? '' : 's'} · {creator.totalViews} views
                    </div>
                  </div>
                </div>
                <span className="px-2 py-1 rounded-lg bg-[#1A1D27] text-[10px] font-semibold text-[#D1D5DB] shrink-0">
                  Channel
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Creator & Supporter Card */}
      <section className="rounded-2xl p-5 bg-gradient-to-br from-[#281122] via-[#17131E] to-[#111319] border border-[#ED1670]/35 shadow-lg">
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#ED1670]/20 text-[#FF5FA2] text-[10px] font-bold uppercase tracking-wider mb-3">
          <Crown className="w-3.5 h-3.5" />
          <span>Creator Access</span>
        </div>
        <h3 className="text-base font-bold text-white mb-1.5">Share with ChatLustora</h3>
        <p className="text-xs text-[#B3B8C8] leading-relaxed mb-4">
          Registered members and 18+ confirmed guests can upload original MP4 or WebM videos for Admin review and community streaming.
        </p>
        <button
          type="button"
          onClick={() => navigate('/videos/upload')}
          className="w-full py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold transition-colors cursor-pointer flex items-center justify-center gap-1.5"
        >
          <Upload className="w-3.5 h-3.5" />
          <span>Upload Video</span>
        </button>
      </section>

      {/* Latest Videos Compact List */}
      <section className="bg-[#111319] border border-[#1F222C] rounded-2xl p-4">
        <div className="flex items-center justify-between mb-3.5">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <VideoIcon className="w-4 h-4 text-[#ED1670]" />
            <span>{language === 'bn' ? 'সর্বশেষ ভিডিও' : 'Latest Videos'}</span>
          </h3>
          <button
            type="button"
            onClick={() => navigate('/videos/category/all')}
            className="text-[11px] font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
          >
            Browse
          </button>
        </div>

        {latestVideos.length === 0 ? (
          <div className="py-5 text-center text-xs text-[#8E93A4]">
            No published videos yet.
          </div>
        ) : (
          <div className="space-y-3">
            {latestVideos.slice(0, 5).map((item) => (
              <div
                key={item.id}
                onClick={() => navigate(`/videos/watch/${item.id}`)}
                className="flex items-center gap-2.5 p-1.5 rounded-xl hover:bg-[#171A23] transition-colors cursor-pointer group"
              >
                <div className="w-20 aspect-video rounded-lg bg-[#08090C] overflow-hidden shrink-0 flex items-center justify-center">
                  {item.thumbnailUrl ? (
                    <img
                      src={item.thumbnailUrl}
                      alt={item.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <Play className="w-4 h-4 text-[#6B7280]" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="text-xs font-semibold text-white line-clamp-2 group-hover:text-[#FF5FA2] transition-colors">
                    {item.title}
                  </h4>
                  <div className="text-[10px] text-[#8E93A4] mt-0.5 truncate">
                    {item.uploaderNickname} · {item.viewCount} views
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );

  return (
    <VideoDashboardShell activeNavId="home" rightSidebar={rightSidebar}>
      <div className="space-y-8">
        {/* Reference Hero Banner */}
        <section className="relative rounded-2xl overflow-hidden border border-[#1F222C] bg-[#111319] min-h-[240px] sm:min-h-[280px] flex items-center shadow-2xl">
          <img
            src={heroBannerImg}
            alt="ChatLustora Video Showcase"
            className="absolute inset-0 w-full h-full object-cover opacity-55"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-[#090A0D] via-[#090A0D]/85 to-transparent" />
          <div className="relative z-10 p-6 sm:p-10 max-w-xl space-y-4">
            <h1 className="text-2xl sm:text-4xl font-extrabold tracking-tight text-white">
              Watch <span className="text-[#ED1670]">•</span> Share{' '}
              <span className="text-[#ED1670]">•</span> Enjoy
            </h1>
            <p className="text-sm text-[#C5C9D6] leading-relaxed">
              Explore curated 18+ community vlogs, Bangla & Desi clips, and verified live stream replays on ChatLustora.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => feedSectionRef.current?.scrollIntoView({ behavior: 'smooth' })}
                className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs sm:text-sm font-bold shadow-lg shadow-[#ED1670]/30 transition-colors cursor-pointer"
              >
                Explore Videos
              </button>
              <button
                type="button"
                onClick={() => navigate('/videos/upload')}
                className="px-4 py-2.5 rounded-xl bg-[#1A1D27]/90 hover:bg-[#242836] border border-[#2C3140] text-white text-xs sm:text-sm font-semibold transition-colors cursor-pointer flex items-center gap-2"
              >
                <Upload className="w-4 h-4 text-[#ED1670]" />
                <span>Upload Video</span>
              </button>
            </div>
            <div className="pt-1 flex flex-wrap items-center gap-3 text-[11px] text-[#9CA3B5]">
              {hasAdultDeclaration ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-400 font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    {isTrusted18Verified
                      ? '18+ Verified Account Active'
                      : '18+ Age Confirmation Active'}
                  </span>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={handleAgeAssuranceClick}
                  className="inline-flex items-center gap-1.5 text-amber-300 hover:text-emerald-300 font-semibold cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    {hasActiveSession
                      ? 'Confirm 18+ Eligibility'
                      : 'Sign In or Confirm 18+ Eligibility'}
                  </span>
                </button>
              )}
              {ageNoticeMessage && <span className="text-slate-300">{ageNoticeMessage}</span>}
            </div>
          </div>
        </section>

        {/* Horizontal VAST Banner Ad (Consent-gated) */}
        <HorizontalVastVideoAd />

        {/* Error Alert (Honest failure reporting) */}
        {loadError && (
          <div className="p-4 rounded-2xl bg-rose-950/35 border border-rose-800/60 text-rose-200 text-xs flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}

        {/* Trending Videos Row */}
        <section ref={feedSectionRef} className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <Flame className="w-5 h-5 text-[#ED1670]" />
              <span>{language === 'bn' ? 'ট্রেন্ডিং ভিডিও' : 'Trending Videos'}</span>
            </h2>
            <button
              type="button"
              onClick={() => navigate('/videos/category/trending')}
              className="text-xs font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
            >
              See all
            </button>
          </div>

          {isLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {[1, 2, 3].map((n) => (
                <div
                  key={n}
                  className="aspect-video rounded-2xl bg-[#111319] border border-[#1E222D] animate-pulse"
                />
              ))}
            </div>
          ) : trendingVideos.length === 0 ? (
            <div className="p-8 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-2">
              <p className="text-sm font-semibold text-white">No trending videos published yet</p>
              <p className="text-xs text-[#8E93A4]">
                Videos approved by Administrators appear here as community views grow.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {trendingVideos.map((v) => (
                <VideoCard key={v.id} video={v} />
              ))}
            </div>
          )}
        </section>

        {/* Popular Categories Row */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <FolderOpen className="w-5 h-5 text-[#ED1670]" />
              <span>{language === 'bn' ? 'জনপ্রিয় ক্যাটাগরি' : 'Popular Categories'}</span>
            </h2>
            <button
              type="button"
              onClick={() => navigate('/videos/category/all')}
              className="text-xs font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
            >
              All categories
            </button>
          </div>

          {categories.length === 0 && !isLoading ? (
            <div className="p-6 rounded-2xl bg-[#111319] border border-[#1E222D] text-center text-xs text-[#8E93A4]">
              Categories will appear once configured in the database.
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              {categories.map((cat) => {
                const bgImg = CATEGORY_ARTWORK[cat.slug] || catEntertainmentImg;
                return (
                  <button
                    key={cat.slug}
                    type="button"
                    onClick={() => navigate(`/videos/category/${encodeURIComponent(cat.slug)}`)}
                    className="relative aspect-[16/10] rounded-2xl overflow-hidden border border-[#1E222D] hover:border-[#ED1670]/70 group text-left cursor-pointer shadow-md"
                  >
                    <img
                      src={bgImg}
                      alt={cat.name.en}
                      className="absolute inset-0 w-full h-full object-cover opacity-70 group-hover:scale-105 transition-transform duration-300"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/45 to-transparent" />
                    <div className="relative z-10 h-full p-3.5 flex flex-col justify-end">
                      <span className="text-sm font-bold text-white group-hover:text-[#FF5FA2] transition-colors">
                        {cat.name[language] || cat.name.en}
                      </span>
                      <span className="text-[11px] text-[#C5C9D6] line-clamp-1">
                        {cat.description?.[language] || cat.description?.en || cat.slug}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* All Published Videos Feed */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <VideoIcon className="w-5 h-5 text-[#ED1670]" />
              <span>{language === 'bn' ? 'কমিউনিটি ভিডিও' : 'Community Feed'}</span>
            </h2>
            <button
              type="button"
              onClick={() => navigate('/videos/upload')}
              className="text-xs font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
            >
              Submit video
            </button>
          </div>

          {!isLoading && latestVideos.length === 0 ? (
            <div className="p-10 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-3">
              <VideoIcon className="w-10 h-10 text-[#6B7280] mx-auto" />
              <h3 className="text-base font-bold text-white">No Published Videos Yet</h3>
              <p className="text-xs text-[#8E93A4] max-w-md mx-auto">
                Be the first creator to upload a video! All uploads undergo Admin moderation review before publishing.
              </p>
              <button
                type="button"
                onClick={() => navigate('/videos/upload')}
                className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold transition-colors cursor-pointer"
              >
                Upload First Video
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {latestVideos.map((v) => (
                <VideoCard key={v.id} video={v} />
              ))}
            </div>
          )}
        </section>
      </div>
    </VideoDashboardShell>
  );
};
