import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Clock,
  Crown,
  Eye,
  Flame,
  FolderOpen,
  Play,
  ShieldCheck,
  Tag as TagIcon,
  TrendingUp,
  Upload,
  Users,
  Video as VideoIcon,
  Zap,
} from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import type {
  VideoCategory,
  VideoItem,
  VideoPlatformSettings,
  VideoTag,
} from '../types';
import {
  videoPlatformService,
  type VideoCreatorSummary,
} from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { VideoCard } from '../components/video/VideoCard';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { SEOHead } from '../components/common/SEOHead';
import { AvatarView } from '../components/common/AvatarView';
import { CommunityPromoBanner } from '../components/common/CommunityPromoBanner';
import { AdPlacementBox } from '../components/ads/AdPlacementBox';

import heroBannerImg from '../assets/images/video_hero_banner_1796394819639.jpg';
import catLiveCamImg from '../assets/images/category_live_cam_1796394819477.jpg';
import catDeshiCultureImg from '../assets/images/category_deshi_culture_1796394819279.jpg';
import catEntertainmentImg from '../assets/images/category_entertainment_1796394819912.jpg';
import catLifestyleImg from '../assets/images/category_vlog_lifestyle_1796394820709.jpg';

const DEFAULT_VIDEO_HERO_TITLE = 'Free Porn Videos & XXX Movies - Sex Videos Tube';
const DEFAULT_VIDEO_HERO_DESC =
  'Stream free HD adult videos, trending community clips, shorts, and Bangla & Desi creator uploads on ChatLustora.';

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

  const [platformSettings, setPlatformSettings] = useState<Partial<VideoPlatformSettings>>({});
  const [trendingVideos, setTrendingVideos] = useState<VideoItem[]>([]);
  const [newestVideos, setNewestVideos] = useState<VideoItem[]>([]);
  const [popularVideos, setPopularVideos] = useState<VideoItem[]>([]);
  const [shortsVideos, setShortsVideos] = useState<VideoItem[]>([]);
  const [categories, setCategories] = useState<VideoCategory[]>([]);
  const [tags, setTags] = useState<VideoTag[]>([]);
  const [creators, setCreators] = useState<VideoCreatorSummary[]>([]);
  const [feedMode, setFeedMode] = useState<'newest' | 'popular'>('newest');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ageNoticeMessage, setAgeNoticeMessage] = useState<string | null>(null);

  const feedSectionRef = useRef<HTMLDivElement | null>(null);



  useEffect(() => {
    let active = true;
    const loadDashboard = async () => {
      setIsLoading(true);
      setLoadError(null);
      const [settingsRes, trendRes, newestRes, popularRes, shortsRes, catRes, tagsRes, creatorRes] =
        await Promise.all([
          videoPlatformService.getPlatformSettings(),
          videoPlatformService.listPublishedVideos({ sort: 'trending', limit: 6 }),
          videoPlatformService.listPublishedVideos({ sort: 'newest', limit: 12 }),
          videoPlatformService.listPublishedVideos({ sort: 'popular', limit: 9 }),
          videoPlatformService.listPublishedVideos({ shorts: true, sort: 'newest', limit: 6 }),
          videoPlatformService.listCategories(),
          videoPlatformService.listTags(),
          videoPlatformService.listCreators(),
        ]);
      if (!active) return;

      if (settingsRes.ok && settingsRes.data?.settings) {
        setPlatformSettings(settingsRes.data.settings);
      }

      if (!newestRes.ok && !trendRes.ok && !popularRes.ok) {
        setLoadError(newestRes.error || trendRes.error || 'Unable to load community videos.');
      } else {
        setTrendingVideos(trendRes.data?.videos || []);
        setNewestVideos(newestRes.data?.videos || []);
        setPopularVideos(popularRes.data?.videos || []);
        setShortsVideos(shortsRes.data?.videos || []);
      }

      if (catRes.ok && catRes.data?.categories) {
        setCategories(catRes.data.categories);
      }
      if (tagsRes.ok && tagsRes.data?.tags) {
        setTags(tagsRes.data.tags);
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

  const heroTitle = platformSettings.heroH1 || DEFAULT_VIDEO_HERO_TITLE;
  const heroDesc = platformSettings.heroDescription || DEFAULT_VIDEO_HERO_DESC;
  const heroCta = platformSettings.heroCtaLabel || 'Watch Now';
  const seoTitle = platformSettings.seoTitle || DEFAULT_VIDEO_HERO_TITLE;
  const seoMetaDesc = platformSettings.seoMetaDescription || DEFAULT_VIDEO_HERO_DESC;

  const featuredVideos = React.useMemo(() => {
    const map = new Map<string, VideoItem>();
    for (const v of trendingVideos) {
      if (v && v.id) map.set(v.id, v);
    }
    for (const v of newestVideos) {
      if (v && v.id && !map.has(v.id)) map.set(v.id, v);
    }
    return Array.from(map.values()).slice(0, 5);
  }, [trendingVideos, newestVideos]);

  const [currentSlideIndex, setCurrentSlideIndex] = useState(0);
  const [isHeroPaused, setIsHeroPaused] = useState(false);

  useEffect(() => {
    if (currentSlideIndex >= featuredVideos.length && featuredVideos.length > 0) {
      setCurrentSlideIndex(0);
    }
  }, [featuredVideos.length, currentSlideIndex]);

  useEffect(() => {
    if (featuredVideos.length <= 1 || isHeroPaused) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (mq.matches) return;

    const interval = setInterval(() => {
      if (document.hidden) return;
      setCurrentSlideIndex((prev) => (prev + 1) % featuredVideos.length);
    }, 6000);

    return () => clearInterval(interval);
  }, [featuredVideos.length, isHeroPaused]);

  const activeSlide = featuredVideos[currentSlideIndex] || null;
  const heroBg = activeSlide?.thumbnailUrl || heroBannerImg;
  const displayTitle = activeSlide?.title || heroTitle;
  const displayDesc = activeSlide
    ? `Uploaded by ${activeSlide.uploaderNickname} · ${activeSlide.viewCount} views`
    : heroDesc;

  const displayedFeedVideos = feedMode === 'popular' ? popularVideos : newestVideos;

  const rightSidebar = (
    <>
      {/* Community Promotional Banner */}
      <CommunityPromoBanner variant="sidebar" />

      {/* ExoClick Ad Slot 6122550 */}
      <div className="rounded-2xl overflow-hidden bg-[#111319] border border-[#1F222C] p-3 text-center">
        <div className="text-[10px] text-[#8E93A4] mb-1.5 uppercase tracking-wider font-semibold">Sponsored Advertisement</div>
        <AdPlacementBox
          slotId="homepage-sidebar-6122550"
          provider="exoclick"
          adUnitId="6122550"
          position="sidebar-horizontal"
          isVertical={false}
          className="mx-auto"
        />
      </div>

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
                  <AvatarView
                    avatar={creator.avatar}
                    nickname={creator.nickname}
                    fallback={creator.nickname.charAt(0).toUpperCase()}
                    className="w-8 h-8 rounded-full text-xs"
                  />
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

      {/* ExoClick Ad Slot 6122552 */}
      <div className="rounded-2xl overflow-hidden bg-[#111319] border border-[#1F222C] p-3 text-center">
        <div className="text-[10px] text-[#8E93A4] mb-1.5 uppercase tracking-wider font-semibold">Sponsored Advertisement</div>
        <AdPlacementBox
          slotId="homepage-sidebar-6122552"
          provider="exoclick"
          adUnitId="6122552"
          position="sidebar-horizontal"
          isVertical={false}
          className="mx-auto"
        />
      </div>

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

      {/* Latest / Trending Now Compact List */}
      <section className="bg-[#111319] border border-[#1F222C] rounded-2xl p-4">
        <div className="flex items-center justify-between mb-3.5">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <VideoIcon className="w-4 h-4 text-[#ED1670]" />
            <span>{language === 'bn' ? 'সর্বশেষ ভিডিও' : 'Trending & New'}</span>
          </h3>
          <button
            type="button"
            onClick={() => navigate('/videos/popular')}
            className="text-[11px] font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
          >
            Browse
          </button>
        </div>

        {newestVideos.length === 0 ? (
          <div className="py-5 text-center text-xs text-[#8E93A4]">
            No published videos yet.
          </div>
        ) : (
          <div className="space-y-3">
            {newestVideos.slice(0, 5).map((item) => (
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
    <VideoDashboardShell activeNavId="home" rightSidebar={rightSidebar} categories={categories}>
      <SEOHead
        title={seoTitle}
        rawTitle={true}
        description={seoMetaDesc}
        canonicalPath="/videos"
        faviconHref="/video-favicon.svg"
      />

      <div className="space-y-8">
        {/* Hero Banner (Dynamic Video Carousel) */}
        <section
          onMouseEnter={() => setIsHeroPaused(true)}
          onMouseLeave={() => setIsHeroPaused(false)}
          className="relative rounded-2xl overflow-hidden border border-[#1F222C] bg-[#111319] min-h-[260px] sm:min-h-[300px] flex items-center shadow-2xl group"
        >
          <img
            src={heroBg}
            alt={displayTitle}
            className="absolute inset-0 w-full h-full object-cover opacity-60 transition-all duration-700 group-hover:scale-105"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-[#090A0D] via-[#090A0D]/90 to-transparent" />
          <div className="relative z-10 p-6 sm:p-10 max-w-2xl space-y-4 w-full">
            <div className="flex items-center gap-2">
              <span className="px-2.5 py-1 rounded-lg bg-[#ED1670]/20 text-[#FF5FA2] text-[10px] font-bold tracking-wider uppercase">
                {activeSlide ? 'Featured Video' : 'Featured Hub'}
              </span>
              {activeSlide?.viewCount !== undefined && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[#C5C9D6]">
                  <Eye className="w-3.5 h-3.5 text-[#ED1670]" />
                  <span>{activeSlide.viewCount} views</span>
                </span>
              )}
            </div>

            <h1 className="text-2xl sm:text-4xl font-extrabold tracking-tight text-white leading-tight line-clamp-2">
              {displayTitle}
            </h1>
            <p className="text-sm text-[#C5C9D6] leading-relaxed line-clamp-2">{displayDesc}</p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => {
                  if (activeSlide) {
                    navigate(`/videos/watch/${activeSlide.id}`);
                  } else {
                    feedSectionRef.current?.scrollIntoView({ behavior: 'smooth' });
                  }
                }}
                className="px-6 py-3 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs sm:text-sm font-bold shadow-lg shadow-[#ED1670]/30 transition-colors cursor-pointer flex items-center gap-2"
              >
                <Play className="w-4 h-4 fill-white" />
                <span>{activeSlide ? 'Watch Now' : heroCta}</span>
              </button>

              {featuredVideos.length > 1 && (
                <div className="flex items-center gap-1.5 ml-auto">
                  <button
                    type="button"
                    onClick={() =>
                      setCurrentSlideIndex((prev) => (prev - 1 + featuredVideos.length) % featuredVideos.length)
                    }
                    aria-label="Previous slide"
                    className="p-2 rounded-xl bg-[#1A1D27]/90 hover:bg-[#242836] border border-[#2C3140] text-white transition-colors cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setCurrentSlideIndex((prev) => (prev + 1) % featuredVideos.length)}
                    aria-label="Next slide"
                    className="p-2 rounded-xl bg-[#1A1D27]/90 hover:bg-[#242836] border border-[#2C3140] text-white transition-colors cursor-pointer"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>

            {/* Slide Indicators */}
            {featuredVideos.length > 1 && (
              <div className="flex items-center gap-1.5 pt-1">
                {featuredVideos.map((vid, idx) => (
                  <button
                    key={vid.id}
                    type="button"
                    onClick={() => setCurrentSlideIndex(idx)}
                    aria-label={`Go to slide ${idx + 1}`}
                    className={`h-1.5 rounded-full transition-all cursor-pointer ${
                      idx === currentSlideIndex ? 'w-6 bg-[#ED1670]' : 'w-2 bg-[#3A3F50]'
                    }`}
                  />
                ))}
              </div>
            )}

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

        {/* Real Tags Explorer (Only when DB tags exist) */}
        {tags.length > 0 && (
          <section className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-xs font-bold text-[#9CA3B5] mr-1">
              <TagIcon className="w-3.5 h-3.5 text-[#ED1670]" />
              <span>Tags:</span>
            </span>
            {tags.slice(0, 14).map((tag) => (
              <button
                key={tag.slug}
                type="button"
                onClick={() => navigate(`/videos/tag/${encodeURIComponent(tag.slug)}`)}
                className="px-2.5 py-1 rounded-lg bg-[#111319] hover:bg-[#ED1670]/20 border border-[#1E222D] hover:border-[#ED1670]/60 text-xs font-medium text-[#C5C9D6] hover:text-[#FF5FA2] transition-colors cursor-pointer"
              >
                #{tag.slug}
              </button>
            ))}
          </section>
        )}

        {/* Error Alert */}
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
              <span>{language === 'bn' ? 'ট্রেন্ডিং ভিডিও' : 'Trending Now'}</span>
            </h2>
            <button
              type="button"
              onClick={() => navigate('/videos/trending')}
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

        {/* Shorts Strip (Only shown if real published Shorts exist) */}
        {shortsVideos.length > 0 && (
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-white flex items-center gap-2">
                <Zap className="w-5 h-5 text-[#ED1670]" />
                <span>{language === 'bn' ? 'শর্টস ক্লিপ' : 'Shorts'}</span>
              </h2>
              <button
                type="button"
                onClick={() => navigate('/videos/shorts')}
                className="text-xs font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
              >
                View Shorts
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {shortsVideos.map((v) => (
                <VideoCard key={v.id} video={v} />
              ))}
            </div>
          </section>
        )}

        {/* Popular Categories Row (Real DB categories, zero fake counts) */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <FolderOpen className="w-5 h-5 text-[#ED1670]" />
              <span>{language === 'bn' ? 'জনপ্রিয় ক্যাটাগরি' : 'Browse Categories'}</span>
            </h2>
            <button
              type="button"
              onClick={() => navigate('/videos/categories')}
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

        {/* Newest & Popular Videos Feed */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setFeedMode('newest')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer transition-colors ${
                  feedMode === 'newest'
                    ? 'bg-[#ED1670] text-white'
                    : 'bg-[#111319] text-[#A0A4B3] border border-[#1E222D] hover:text-white'
                }`}
              >
                <Clock className="w-3.5 h-3.5" />
                <span>{language === 'bn' ? 'সর্বশেষ' : 'Newest Videos'}</span>
              </button>
              <button
                type="button"
                onClick={() => setFeedMode('popular')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer transition-colors ${
                  feedMode === 'popular'
                    ? 'bg-[#ED1670] text-white'
                    : 'bg-[#111319] text-[#A0A4B3] border border-[#1E222D] hover:text-white'
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                <span>{language === 'bn' ? 'জনপ্রিয়' : 'Most Viewed'}</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => navigate(feedMode === 'popular' ? '/videos/popular' : '/videos/newest')}
              className="text-xs font-semibold text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
            >
              View full feed
            </button>
          </div>

          {!isLoading && displayedFeedVideos.length === 0 ? (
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
              {displayedFeedVideos.map((v) => (
                <VideoCard key={v.id} video={v} />
              ))}
            </div>
          )}
        </section>
      </div>
    </VideoDashboardShell>
  );
};
