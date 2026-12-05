import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  Info,
  MessageSquare,
  Play,
  Send,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Tag as TagIcon,
  ThumbsDown,
  ThumbsUp,
  UserPlus,
  Video as VideoIcon,
} from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import { useAuth } from '../context/AuthContext';
import type {
  VideoAdSettings,
  VideoComment,
  VideoEngagementSummary,
  VideoItem,
  VideoPlatformSettings,
} from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { InStreamVastVideoPlayer } from '../components/ads/InStreamVastVideoPlayer';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { SEOHead } from '../components/common/SEOHead';
import { AvatarView } from '../components/common/AvatarView';
import { CommunityPromoBanner } from '../components/common/CommunityPromoBanner';

function toIsoDuration(seconds?: number): string | undefined {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `PT${h > 0 ? `${h}H` : ''}${m > 0 ? `${m}M` : ''}${s}S`;
}

export const VideoWatchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const { hasActiveSession } = useAuth();
  const videoId = params?.videoId || '';

  const [video, setVideo] = useState<(VideoItem & { playbackExpiresAt?: string }) | null>(null);
  const [relatedVideos, setRelatedVideos] = useState<VideoItem[]>([]);
  const [adSettings, setAdSettings] = useState<VideoAdSettings | null>(null);
  const [platformSettings, setPlatformSettings] = useState<Partial<VideoPlatformSettings> | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Real DB-backed engagement state
  const [engagement, setEngagement] = useState<VideoEngagementSummary>({
    likesCount: 0,
    dislikesCount: 0,
    favoritesCount: 0,
    commentsCount: 0,
    creatorSubscribersCount: 0,
    viewerReaction: null,
    viewerFavorited: false,
    viewerSubscribed: false,
    tablesAvailable: true,
  });
  const [engagementFeedback, setEngagementFeedback] = useState<string | null>(null);
  const [engagementBusy, setEngagementBusy] = useState<boolean>(false);

  // Collapsible Comments (collapsed by default!)
  const [commentsExpanded, setCommentsExpanded] = useState<boolean>(false);
  const [comments, setComments] = useState<VideoComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState<boolean>(false);
  const [commentsLoaded, setCommentsLoaded] = useState<boolean>(false);
  const [commentText, setCommentText] = useState<string>('');
  const [commentSubmitting, setCommentSubmitting] = useState<boolean>(false);
  const [commentError, setCommentError] = useState<string | null>(null);

  // Collapsible About
  const [aboutExpanded, setAboutExpanded] = useState<boolean>(false);

  // Report modal
  const [showReportModal, setShowReportModal] = useState<boolean>(false);
  const [reportReason, setReportReason] = useState<string>('inappropriate');
  const [reportDetails, setReportDetails] = useState<string>('');
  const [reportSubmitting, setReportSubmitting] = useState<boolean>(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportSuccess, setReportSuccess] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    const loadWatchData = async () => {
      if (!videoId) {
        setErrorMsg('No video identifier specified.');
        setLoading(false);
        return;
      }

      setLoading(true);
      setErrorMsg(null);
      setVideo(null);
      setCommentsExpanded(false);
      setComments([]);
      setCommentsLoaded(false);
      setEngagementFeedback(null);

      const [detailRes, adRes, settingsRes, engRes] = await Promise.all([
        videoPlatformService.getVideoById(videoId),
        videoPlatformService.getAdSettings(),
        videoPlatformService.getPlatformSettings(),
        videoPlatformService.getEngagement(videoId),
      ]);

      if (!active) return;

      if (adRes.ok && adRes.data?.settings) {
        setAdSettings(adRes.data.settings);
      }
      if (settingsRes.ok && settingsRes.data?.settings) {
        setPlatformSettings(settingsRes.data.settings);
      }

      if (!detailRes.ok || !detailRes.data?.video) {
        setErrorMsg(
          detailRes.error ||
            'This video could not be found, is still pending Admin review, or private video playback is unavailable.'
        );
        setLoading(false);
        return;
      }

      const loadedVideo = detailRes.data.video;
      setVideo(loadedVideo);
      if (engRes.ok && engRes.data?.engagement) {
        setEngagement(engRes.data.engagement);
      } else {
        setEngagement((prev) => ({
          ...prev,
          likesCount: loadedVideo.likesCount || 0,
          dislikesCount: loadedVideo.dislikesCount || 0,
          commentsCount: loadedVideo.commentsCount || 0,
        }));
      }
      setLoading(false);

      const relRes = await videoPlatformService.listPublishedVideos({
        category: loadedVideo.categorySlug,
        limit: 8,
      });
      if (active && relRes.ok && relRes.data?.videos) {
        const filtered = relRes.data.videos.filter((v) => v.id !== loadedVideo.id);
        setRelatedVideos(filtered);
        if (filtered.length < 3) {
          const moreRes = await videoPlatformService.listPublishedVideos({ sort: 'newest', limit: 8 });
          if (active && moreRes.ok && moreRes.data?.videos) {
            const seen = new Set([loadedVideo.id, ...filtered.map((x) => x.id)]);
            setRelatedVideos([
              ...filtered,
              ...moreRes.data.videos.filter((x) => !seen.has(x.id)),
            ]);
          }
        }
      }
    };

    loadWatchData();
    return () => {
      active = false;
    };
  }, [videoId]);

  const handleToggleComments = async () => {
    const nextOpen = !commentsExpanded;
    setCommentsExpanded(nextOpen);
    if (nextOpen && !commentsLoaded && video) {
      setCommentsLoading(true);
      setCommentError(null);
      const res = await videoPlatformService.listComments(video.id);
      setCommentsLoading(false);
      setCommentsLoaded(true);
      if (!res.ok) {
        setCommentError(res.error || 'Unable to load comments.');
      } else {
        setComments(res.data?.comments || []);
        const nextCommentsCount = res.data?.commentsCount;
        if (typeof nextCommentsCount === 'number') {
          setEngagement((prev) => ({ ...prev, commentsCount: nextCommentsCount }));
        }
        if (res.data?.schemaReady === false && res.data?.message) {
          setCommentError(res.data.message);
        }
      }
    }
  };

  const handleReaction = async (reaction: 'like' | 'dislike') => {
    if (!video || engagementBusy) return;
    setEngagementFeedback(null);
    if (!hasActiveSession) {
      setEngagementFeedback('Sign in or enter as an 18+ confirmed guest to rate videos.');
      return;
    }
    setEngagementBusy(true);
    const res = await videoPlatformService.toggleReaction(video.id, reaction);
    setEngagementBusy(false);
    if (!res.ok || !res.data) {
      setEngagementFeedback(res.error || 'Unable to save reaction.');
      return;
    }
    setEngagement((prev) => ({
      ...prev,
      viewerReaction: res.data!.viewerReaction,
      likesCount: res.data!.likesCount,
      dislikesCount: res.data!.dislikesCount,
    }));
  };

  const handleFavorite = async () => {
    if (!video || engagementBusy) return;
    setEngagementFeedback(null);
    if (!hasActiveSession) {
      setEngagementFeedback('Sign in or enter as an 18+ confirmed guest to save favorites.');
      return;
    }
    setEngagementBusy(true);
    const res = await videoPlatformService.toggleFavorite(video.id);
    setEngagementBusy(false);
    if (!res.ok || !res.data) {
      setEngagementFeedback(res.error || 'Unable to update favorite status.');
      return;
    }
    setEngagement((prev) => ({
      ...prev,
      viewerFavorited: res.data!.viewerFavorited,
    }));
  };

  const handleSubscribe = async () => {
    if (!video || engagementBusy) return;
    setEngagementFeedback(null);
    if (!hasActiveSession) {
      setEngagementFeedback('Sign in or enter as an 18+ confirmed guest to follow creators.');
      return;
    }
    setEngagementBusy(true);
    const res = await videoPlatformService.toggleCreatorSubscribe(video.uploaderNickname);
    setEngagementBusy(false);
    if (!res.ok || !res.data) {
      setEngagementFeedback(res.error || 'Unable to update subscription.');
      return;
    }
    setEngagement((prev) => ({
      ...prev,
      viewerSubscribed: res.data!.subscribed,
      creatorSubscribersCount: res.data!.subscribersCount,
    }));
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!video || !commentText.trim() || commentSubmitting) return;
    setCommentSubmitting(true);
    setCommentError(null);
    const res = await videoPlatformService.addComment(video.id, commentText.trim());
    setCommentSubmitting(false);
    if (!res.ok || !res.data?.comment) {
      setCommentError(res.error || 'Failed to post comment.');
      return;
    }
    setComments((prev) => [res.data!.comment, ...prev]);
    setEngagement((prev) => ({ ...prev, commentsCount: res.data!.commentsCount }));
    setCommentText('');
  };

  const handleShare = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(window.location.href).catch(() => {});
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    }
  };

  const submitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!video) return;
    setReportSubmitting(true);
    setReportError(null);

    const res = await videoPlatformService.submitReport({
      videoId: video.id,
      reason: reportReason,
      details: reportDetails,
    });
    setReportSubmitting(false);

    if (!res.ok) {
      setReportError(res.error || 'Unable to submit video report.');
      return;
    }

    setReportSuccess(true);
    setReportDetails('');
    setTimeout(() => {
      setReportSuccess(false);
      setShowReportModal(false);
    }, 1800);
  };

  const isIndexablePublicVideo = Boolean(
    video && video.status === 'published' && (video.visibility || 'public') === 'public'
  );

  // Build strict VideoObject JSON-LD from real DB fields (NO signed R2 URLs)
  const videoJsonLd = useMemo(() => {
    if (!video) return undefined;
    const obj: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'VideoObject',
      name: video.seoTitle || video.title,
      description: video.seoMetaDescription || video.description || video.title,
      uploadDate: video.publishedAt || video.createdAt,
      embedUrl: `https://chatlustora.com/videos/watch/${video.id}`,
      interactionStatistic: {
        '@type': 'InteractionCounter',
        interactionType: { '@type': 'WatchAction' },
        userInteractionCount: Number(video.viewCount || 0),
      },
      author: {
        '@type': 'Person',
        name: video.uploaderNickname,
      },
    };
    if (video.thumbnailUrl) {
      obj.thumbnailUrl = [video.thumbnailUrl];
    }
    const isoDur = toIsoDuration(video.durationSeconds);
    if (isoDur) {
      obj.duration = isoDur;
    }
    return obj;
  }, [video]);

  return (
    <VideoDashboardShell activeNavId="videos">
      {video ? (
        <SEOHead
          title={video.seoTitle || video.title}
          description={video.seoMetaDescription || video.description || `${video.title} on ChatLustora 18+ Video Tube.`}
          canonicalPath={`/videos/watch/${video.id}`}
          ogImage={video.thumbnailUrl}
          noindex={!isIndexablePublicVideo}
          jsonLd={videoJsonLd}
          faviconHref="/video-favicon.svg"
        />
      ) : (
        <SEOHead
          title="Watch Video"
          canonicalPath="/videos/watch"
          noindex={true}
          faviconHref="/video-favicon.svg"
        />
      )}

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

          <div className="inline-flex items-center gap-2 text-xs text-emerald-300 font-semibold bg-emerald-950/50 px-3 py-1 rounded-lg border border-emerald-800/50">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>18+ Moderated Video Stream</span>
          </div>
        </div>

        {loading ? (
          <div className="aspect-video rounded-2xl bg-[#111319] border border-[#1E222D] animate-pulse flex items-center justify-center text-xs text-[#8E93A4]">
            Loading authorized video stream...
          </div>
        ) : errorMsg || !video ? (
          <div className="p-10 rounded-2xl bg-[#111319] border border-[#1E222D] text-center space-y-4">
            <ShieldAlert className="w-12 h-12 text-[#ED1670] mx-auto" />
            <h2 className="text-xl font-bold text-white">Video Unavailable</h2>
            <p className="text-sm text-[#9CA3B5] max-w-lg mx-auto">{errorMsg}</p>
            <button
              type="button"
              onClick={() => navigate('/videos')}
              className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer"
            >
              Return to Video Hub
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Main Video Player Column */}
            <div className="lg:col-span-8 space-y-5">
              <InStreamVastVideoPlayer
                videoId={video.id}
                videoUrl={video.videoUrl}
                posterUrl={video.thumbnailUrl}
                title={video.title}
                adSettings={adSettings}
                playerSettings={platformSettings}
                onMainVideoPlayStarted={() => videoPlatformService.recordView(video.id)}
                onVideoEndedNext={() => {
                  if (relatedVideos.length > 0) {
                    navigate(`/videos/watch/${relatedVideos[0].id}`);
                  }
                }}
              />

              {/* Metadata + Action Bar Card */}
              <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-5 space-y-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold mb-1.5">
                    <button
                      type="button"
                      onClick={() => navigate(`/videos/category/${encodeURIComponent(video.categorySlug)}`)}
                      className="text-[#ED1670] hover:text-[#FF5FA2] uppercase cursor-pointer"
                    >
                      {video.categorySlug}
                    </button>
                    <span className="text-[#64687A]">•</span>
                    <span className="inline-flex items-center gap-1 text-[#9CA3B5] tabular-nums">
                      <Eye className="w-3.5 h-3.5" />
                      {video.viewCount} views
                    </span>
                    {video.publishedAt && (
                      <>
                        <span className="text-[#64687A]">•</span>
                        <span className="text-[#8E93A4] font-normal">
                          {new Date(video.publishedAt).toLocaleDateString()}
                        </span>
                      </>
                    )}
                  </div>
                  <h1 className="text-xl sm:text-2xl font-bold text-white leading-snug">
                    {video.title}
                  </h1>
                </div>

                {/* Clickable Tags */}
                {Array.isArray(video.tags) && video.tags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <TagIcon className="w-3.5 h-3.5 text-[#ED1670]" />
                    {video.tags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => navigate(`/videos/tag/${encodeURIComponent(tag)}`)}
                        className="px-2.5 py-1 rounded-lg bg-[#171A24] hover:bg-[#ED1670]/20 border border-[#242836] hover:border-[#ED1670]/60 text-xs font-medium text-[#C5C9D6] hover:text-[#FF5FA2] cursor-pointer transition-colors"
                      >
                        #{tag}
                      </button>
                    ))}
                  </div>
                )}

                {/* Action Bar: Like, Dislike, Favorite, Comments Toggle, Share, About, Report */}
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    disabled={engagementBusy}
                    onClick={() => handleReaction('like')}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold cursor-pointer transition-colors ${
                      engagement.viewerReaction === 'like'
                        ? 'bg-[#ED1670]/20 border-[#ED1670] text-[#FF5FA2]'
                        : 'bg-[#181B24] hover:bg-[#222634] border-[#262A38] text-slate-200'
                    }`}
                  >
                    <ThumbsUp className="w-3.5 h-3.5" />
                    <span>Like</span>
                    <span className="tabular-nums text-[11px] opacity-85">({engagement.likesCount})</span>
                  </button>

                  <button
                    type="button"
                    disabled={engagementBusy}
                    onClick={() => handleReaction('dislike')}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold cursor-pointer transition-colors ${
                      engagement.viewerReaction === 'dislike'
                        ? 'bg-rose-950/60 border-rose-500 text-rose-200'
                        : 'bg-[#181B24] hover:bg-[#222634] border-[#262A38] text-slate-200'
                    }`}
                  >
                    <ThumbsDown className="w-3.5 h-3.5" />
                    <span className="tabular-nums text-[11px] opacity-85">({engagement.dislikesCount})</span>
                  </button>

                  <button
                    type="button"
                    disabled={engagementBusy}
                    onClick={handleFavorite}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold cursor-pointer transition-colors ${
                      engagement.viewerFavorited
                        ? 'bg-amber-950/60 border-amber-500 text-amber-200'
                        : 'bg-[#181B24] hover:bg-[#222634] border-[#262A38] text-slate-200'
                    }`}
                  >
                    <Bookmark className="w-3.5 h-3.5" />
                    <span>{engagement.viewerFavorited ? 'Saved' : 'Favorite'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleToggleComments}
                    aria-expanded={commentsExpanded}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold cursor-pointer transition-colors ${
                      commentsExpanded
                        ? 'bg-[#ED1670] border-[#ED1670] text-white'
                        : 'bg-[#181B24] hover:bg-[#222634] border-[#262A38] text-slate-200'
                    }`}
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Comments ({engagement.commentsCount})</span>
                    {commentsExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>

                  <button
                    type="button"
                    onClick={handleShare}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#181B24] hover:bg-[#222634] text-slate-200 border border-[#262A38] text-xs font-semibold cursor-pointer"
                  >
                    {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Share2 className="w-3.5 h-3.5" />}
                    <span>{copiedLink ? 'Copied' : 'Share'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setAboutExpanded((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#181B24] hover:bg-[#222634] text-slate-200 border border-[#262A38] text-xs font-semibold cursor-pointer"
                  >
                    <Info className="w-3.5 h-3.5" />
                    <span>About</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setReportError(null);
                      setReportSuccess(false);
                      setShowReportModal(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#181B24] hover:bg-rose-950/50 text-[#9CA3B5] hover:text-rose-300 border border-[#262A38] text-xs font-semibold cursor-pointer"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>Report</span>
                  </button>
                </div>

                {engagementFeedback && (
                  <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-800/60 text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2">
                    <span>{engagementFeedback}</span>
                    {!hasActiveSession && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => navigate('/user/login')}
                          className="underline font-bold cursor-pointer"
                        >
                          Login
                        </button>
                        <button
                          type="button"
                          onClick={() => navigate('/user/guest-entry')}
                          className="underline font-bold cursor-pointer"
                        >
                          18+ Guest Entry
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Creator Info + Follow/Subscribe Button */}
                <div className="flex flex-wrap items-center justify-between gap-4 pt-4 border-t border-[#1E222D]">
                  <button
                    type="button"
                    onClick={() => navigate(`/videos/creator/${encodeURIComponent(video.uploaderNickname)}`)}
                    className="flex items-center gap-3 text-left group cursor-pointer"
                  >
                    <AvatarView
                      nickname={video.uploaderNickname}
                      fallback={video.uploaderNickname.charAt(0).toUpperCase()}
                      className="w-10 h-10 rounded-full text-sm"
                    />
                    <div>
                      <span className="font-bold text-sm text-white group-hover:text-[#FF5FA2] transition-colors block">
                        {video.uploaderNickname}
                      </span>
                      <span className="text-[11px] text-[#8E93A4] tabular-nums">
                        {engagement.creatorSubscribersCount} follower{engagement.creatorSubscribersCount === 1 ? '' : 's'}
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    disabled={engagementBusy}
                    onClick={handleSubscribe}
                    className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                      engagement.viewerSubscribed
                        ? 'bg-[#1D212D] border border-[#2D3344] text-emerald-300 hover:bg-[#252A38]'
                        : 'bg-[#ED1670] hover:bg-[#ff2680] text-white'
                    }`}
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>{engagement.viewerSubscribed ? 'Following' : 'Follow Creator'}</span>
                  </button>
                </div>

                {/* About / Description */}
                {(video.description || aboutExpanded) && (
                  <div className="pt-3 border-t border-[#1A1D26] space-y-2">
                    {video.description && (
                      <p className="text-sm text-[#C5C9D6] leading-relaxed whitespace-pre-line">
                        {video.description}
                      </p>
                    )}
                    {aboutExpanded && (
                      <div className="text-xs text-[#8E93A4] grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2">
                        <div>Visibility: <span className="text-slate-200">{video.visibility || 'public'}</span></div>
                        <div>Category: <span className="text-slate-200">{video.categorySlug}</span></div>
                        <div>Format: <span className="text-slate-200">{video.isShort ? 'Short Clip' : 'Standard Video'}</span></div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Collapsible Comments Drawer (Collapsed by default; opens on click) */}
              {commentsExpanded && (
                <section
                  data-testid="video-comments-section"
                  className="bg-[#111319] border border-[#1F222C] rounded-2xl p-5 space-y-4"
                >
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-bold text-white flex items-center gap-2">
                      <MessageSquare className="w-4 h-4 text-[#ED1670]" />
                      <span>Comments ({engagement.commentsCount})</span>
                    </h2>
                    <button
                      type="button"
                      onClick={() => setCommentsExpanded(false)}
                      className="text-xs text-[#8E93A4] hover:text-white cursor-pointer"
                    >
                      Collapse
                    </button>
                  </div>

                  {hasActiveSession ? (
                    <form onSubmit={handlePostComment} className="flex gap-2">
                      <input
                        type="text"
                        maxLength={600}
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        placeholder="Add a respectful comment..."
                        className="flex-1 px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-[#242836] text-xs text-white placeholder-[#6B7280] focus:outline-none focus:border-[#ED1670]"
                      />
                      <button
                        type="submit"
                        disabled={commentSubmitting || commentText.trim().length < 2}
                        className="px-4 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>{commentSubmitting ? 'Posting...' : 'Post'}</span>
                      </button>
                    </form>
                  ) : (
                    <div className="p-3 rounded-xl bg-[#0B0D12] border border-[#222634] text-xs text-[#9CA3B5] flex flex-wrap items-center justify-between gap-2">
                      <span>Sign in or enter as an 18+ confirmed guest to leave a comment.</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => navigate('/user/login')}
                          className="text-[#FF5FA2] font-bold hover:underline cursor-pointer"
                        >
                          Login
                        </button>
                        <button
                          type="button"
                          onClick={() => navigate('/user/guest-entry')}
                          className="text-white font-bold hover:underline cursor-pointer"
                        >
                          Guest Entry
                        </button>
                      </div>
                    </div>
                  )}

                  {commentError && (
                    <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-800/60 text-rose-200 text-xs">
                      {commentError}
                    </div>
                  )}

                  {commentsLoading ? (
                    <div className="py-6 text-center text-xs text-[#8E93A4]">Loading comments...</div>
                  ) : comments.length === 0 ? (
                    <div className="py-6 text-center text-xs text-[#8E93A4]">
                      No comments yet. Be the first to comment.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {comments.map((c) => (
                        <div
                          key={c.id}
                          className="p-3.5 rounded-xl bg-[#0B0D12] border border-[#1E222D] flex items-start gap-3"
                        >
                          <AvatarView
                            avatar={c.authorAvatar}
                            nickname={c.authorNickname}
                            fallback={c.authorNickname.charAt(0).toUpperCase()}
                            className="w-8 h-8 rounded-full text-xs shrink-0"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-white truncate">
                                {c.authorNickname}
                              </span>
                              <span className="text-[10px] text-[#6E7385] shrink-0">
                                {new Date(c.createdAt).toLocaleDateString()}
                              </span>
                            </div>
                            <p className="text-xs text-[#C5C9D6] leading-relaxed break-words">{c.body}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              <HorizontalVastVideoAd />

              {/* Community Promotional Banner (Watch Variant) */}
              <CommunityPromoBanner variant="watch" />
            </div>

            {/* Related Videos Sidebar */}
            <div className="lg:col-span-4 space-y-4">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <VideoIcon className="w-4 h-4 text-[#ED1670]" />
                <span>Related Videos</span>
              </h3>

              {relatedVideos.length === 0 ? (
                <div className="p-6 rounded-2xl bg-[#111319] border border-[#1E222D] text-center text-xs text-[#8E93A4]">
                  No additional videos published yet.
                </div>
              ) : (
                <div className="space-y-3">
                  {relatedVideos.map((rel) => (
                    <div
                      key={rel.id}
                      onClick={() => navigate(`/videos/watch/${rel.id}`)}
                      className="bg-[#111319] border border-[#1E222D] hover:border-[#ED1670]/60 rounded-xl p-2.5 flex gap-3 cursor-pointer group transition-all"
                    >
                      <div className="w-28 aspect-video bg-[#08090C] rounded-lg overflow-hidden shrink-0 flex items-center justify-center">
                        {rel.thumbnailUrl ? (
                          <img
                            src={rel.thumbnailUrl}
                            alt={rel.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                          />
                        ) : (
                          <Play className="w-4 h-4 text-[#6B7280]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 flex flex-col justify-between">
                        <h4 className="font-bold text-xs text-white line-clamp-2 group-hover:text-[#FF5FA2]">
                          {rel.title}
                        </h4>
                        <div className="text-[11px] text-[#8E93A4]">
                          <span className="block truncate">{rel.uploaderNickname}</span>
                          <span className="text-[#ED1670] font-semibold">{rel.viewCount} views</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Report Modal */}
      {showReportModal && video && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#111319] border border-[#242836] rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-white mb-1.5">Report Video Content</h3>
            <p className="text-xs text-[#8E93A4] mb-4">
              Reports are stored directly for Administrator safety review.
            </p>

            {!hasActiveSession && (
              <div className="mb-4 p-3 rounded-xl bg-amber-950/40 border border-amber-800/60 text-amber-200 text-xs">
                Please{' '}
                <button
                  type="button"
                  onClick={() => navigate('/user/login')}
                  className="underline font-bold cursor-pointer"
                >
                  sign in
                </button>{' '}
                or{' '}
                <button
                  type="button"
                  onClick={() => navigate('/user/guest-entry')}
                  className="underline font-bold cursor-pointer"
                >
                  confirm 18+ guest access
                </button>{' '}
                to submit verified safety reports.
              </div>
            )}

            {reportSuccess ? (
              <div className="py-8 text-center">
                <div className="w-12 h-12 rounded-full bg-emerald-950 border border-emerald-800 text-emerald-400 flex items-center justify-center mx-auto mb-3">
                  <Check className="w-6 h-6" />
                </div>
                <h4 className="font-bold text-white text-base">Report Submitted</h4>
                <p className="text-xs text-[#8E93A4] mt-1">Thank you for helping protect ChatLustora.</p>
              </div>
            ) : (
              <form onSubmit={submitReport} className="space-y-4">
                {reportError && (
                  <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs">
                    {reportError}
                  </div>
                )}

                <div className="space-y-2">
                  {[
                    { id: 'inappropriate', label: 'Inappropriate or policy-violating content' },
                    { id: 'non_consensual', label: 'Non-consensual imagery or privacy violation' },
                    { id: 'underage_concern', label: 'Suspected underage content (urgent)' },
                    { id: 'harassment', label: 'Harassment or hate speech' },
                    { id: 'copyright', label: 'Copyright infringement' },
                    { id: 'spam', label: 'Spam or misleading content' },
                  ].map((opt) => (
                    <label
                      key={opt.id}
                      className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all ${
                        reportReason === opt.id
                          ? 'bg-[#24121E] border-[#ED1670] text-white'
                          : 'bg-[#0C0E13] border-[#222634] text-[#C5C9D6]'
                      }`}
                    >
                      <input
                        type="radio"
                        name="reportReason"
                        value={opt.id}
                        checked={reportReason === opt.id}
                        onChange={() => setReportReason(opt.id)}
                        className="accent-[#ED1670]"
                      />
                      <span className="text-xs font-medium">{opt.label}</span>
                    </label>
                  ))}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#C5C9D6] mb-1">
                    Additional context (optional)
                  </label>
                  <textarea
                    rows={2}
                    maxLength={500}
                    value={reportDetails}
                    onChange={(e) => setReportDetails(e.target.value)}
                    placeholder="Optional details for Admin review..."
                    className="w-full px-3 py-2 rounded-xl bg-[#0C0E13] border border-[#222634] text-xs text-white"
                  />
                </div>

                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowReportModal(false)}
                    className="px-4 py-2 rounded-xl bg-[#1A1D27] text-[#C5C9D6] text-xs font-bold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={reportSubmitting || !hasActiveSession}
                    className="px-5 py-2 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {reportSubmitting ? 'Submitting...' : 'Submit Report'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </VideoDashboardShell>
  );
};
