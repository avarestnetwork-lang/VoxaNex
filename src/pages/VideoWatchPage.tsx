import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Eye,
  Play,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Video as VideoIcon,
} from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import { useAuth } from '../context/AuthContext';
import type { VideoAdSettings, VideoItem } from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { InStreamVastVideoPlayer } from '../components/ads/InStreamVastVideoPlayer';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

export const VideoWatchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const { hasActiveSession } = useAuth();
  const videoId = params?.videoId || '';

  const [video, setVideo] = useState<(VideoItem & { playbackExpiresAt?: string }) | null>(null);
  const [relatedVideos, setRelatedVideos] = useState<VideoItem[]>([]);
  const [adSettings, setAdSettings] = useState<VideoAdSettings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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

      const [detailRes, adRes] = await Promise.all([
        videoPlatformService.getVideoById(videoId),
        videoPlatformService.getAdSettings(),
      ]);

      if (!active) return;

      if (adRes.ok && adRes.data?.settings) {
        setAdSettings(adRes.data.settings);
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
      setLoading(false);

      const relRes = await videoPlatformService.listPublishedVideos({
        category: loadedVideo.categorySlug,
        limit: 8,
      });
      if (active && relRes.ok && relRes.data?.videos) {
        setRelatedVideos(relRes.data.videos.filter((v) => v.id !== loadedVideo.id));
      }
    };

    loadWatchData();
    return () => {
      active = false;
    };
  }, [videoId]);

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

  return (
    <VideoDashboardShell activeNavId="videos">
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
            <span>18+ Private R2 Signed Stream</span>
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
                onMainVideoPlayStarted={() => videoPlatformService.recordView(video.id)}
              />

              <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-5 space-y-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#ED1670] font-semibold mb-1.5">
                    <span className="uppercase">{video.categorySlug}</span>
                    <span>•</span>
                    <span className="inline-flex items-center gap-1 text-[#9CA3B5] tabular-nums">
                      <Eye className="w-3.5 h-3.5" />
                      {video.viewCount} views
                    </span>
                  </div>
                  <h1 className="text-xl sm:text-2xl font-bold text-white">{video.title}</h1>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 pt-4 border-t border-[#1E222D]">
                  <button
                    type="button"
                    onClick={() => navigate(`/videos/creator/${encodeURIComponent(video.uploaderNickname)}`)}
                    className="flex items-center gap-3 text-left group cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-full bg-[#241626] border border-[#ED1670]/50 flex items-center justify-center text-[#FF5FA2] font-bold text-sm">
                      {video.uploaderNickname.charAt(0).toUpperCase()}
                    </div>
                    <div>
                      <span className="font-bold text-sm text-white group-hover:text-[#FF5FA2] transition-colors block">
                        {video.uploaderNickname}
                      </span>
                      <span className="text-[11px] text-[#8E93A4]">Verified Uploader</span>
                    </div>
                  </button>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleShare}
                      className="px-4 py-2 rounded-xl bg-[#181B24] hover:bg-[#222634] text-slate-200 border border-[#262A38] text-xs font-semibold flex items-center gap-2 cursor-pointer"
                    >
                      {copiedLink ? <Check className="w-4 h-4 text-emerald-400" /> : <Share2 className="w-4 h-4" />}
                      <span>{copiedLink ? 'Copied' : 'Share'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setReportError(null);
                        setReportSuccess(false);
                        setShowReportModal(true);
                      }}
                      className="px-3.5 py-2 rounded-xl bg-[#181B24] hover:bg-rose-950/50 text-[#9CA3B5] hover:text-rose-300 border border-[#262A38] text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <AlertTriangle className="w-4 h-4" />
                      <span>Report</span>
                    </button>
                  </div>
                </div>

                {video.description && (
                  <p className="text-sm text-[#C5C9D6] leading-relaxed pt-2">
                    {video.description}
                  </p>
                )}
              </div>

              <HorizontalVastVideoAd />
            </div>

            {/* Related Videos Sidebar */}
            <div className="lg:col-span-4 space-y-4">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <VideoIcon className="w-4 h-4 text-[#ED1670]" />
                <span>Related Videos</span>
              </h3>

              {relatedVideos.length === 0 ? (
                <div className="p-6 rounded-2xl bg-[#111319] border border-[#1E222D] text-center text-xs text-[#8E93A4]">
                  No additional videos in this category yet.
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
