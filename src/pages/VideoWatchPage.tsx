import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from '../context/RouterContext';
import { useAuth } from '../context/AuthContext';
import { VideoItem } from '../types';
import { Video, ThumbsUp, Share2, AlertTriangle, ArrowLeft, Eye, ShieldCheck, Check } from 'lucide-react';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

const FALLBACK_VIDEOS: VideoItem[] = [
  {
    id: 'vid-1',
    uploaderNickname: 'DhakaNights_99',
    title: 'Late night rooftop vibe in Dhaka - Exclusive Cam Session Replay',
    description: 'Enjoying the cool breeze and music with friends from the community! High energy session with live interaction.',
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

export const VideoWatchPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const { user } = useAuth();
  const videoId = params?.videoId || 'vid-1';

  const [video, setVideo] = useState<VideoItem>(
    FALLBACK_VIDEOS.find((v) => v.id === videoId) || FALLBACK_VIDEOS[0]
  );
  const [relatedVideos, setRelatedVideos] = useState<VideoItem[]>(
    FALLBACK_VIDEOS.filter((v) => v.id !== videoId)
  );
  const [hasLiked, setHasLiked] = useState<boolean>(false);
  const [likesCount, setLikesCount] = useState<number>(128);
  const [showReportModal, setShowReportModal] = useState<boolean>(false);
  const [reportReason, setReportReason] = useState<string>('inappropriate');
  const [reportSuccess, setReportSuccess] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  useEffect(() => {
    // Fetch video detail from worker api
    fetch(`/api/videos/${videoId}`)
      .then((res) => res.json())
      .then((data: any) => {
        if (data?.success && data?.video) {
          setVideo(data.video);
        }
      })
      .catch(() => {});
  }, [videoId]);

  const handleLike = () => {
    if (!hasLiked) {
      setHasLiked(true);
      setLikesCount((c) => c + 1);
    } else {
      setHasLiked(false);
      setLikesCount((c) => Math.max(0, c - 1));
    }
  };

  const handleShare = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    }
  };

  const submitReport = (e: React.FormEvent) => {
    e.preventDefault();
    fetch(`/api/videos/${videoId}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reportReason, reporterId: user?.id || 'guest' }),
    })
      .then(() => {})
      .catch(() => {});
    setReportSuccess(true);
    setTimeout(() => {
      setReportSuccess(false);
      setShowReportModal(false);
    }, 2000);
  };

  return (
    <div className="min-h-screen bg-[#080D18] text-slate-100 pb-16">
      {/* Top Navigation Back */}
      <div className="bg-[#0b1222] border-b border-slate-800 px-4 sm:px-6 lg:px-8 py-3">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <button
            onClick={() => navigate('/videos')}
            className="text-xs font-semibold text-slate-300 hover:text-white flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-rose-500" />
            <span>Back to Video Gallery</span>
          </button>
          <div className="flex items-center gap-2 text-xs text-rose-400 font-semibold bg-rose-950/40 px-3 py-1 rounded-full border border-rose-800/60">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>18+ Age Verified Secure Player</span>
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
          {/* Main Video Section */}
          <div className="lg:col-span-8">
            {/* Video Player */}
            <div className="relative aspect-video w-full bg-black rounded-2xl overflow-hidden shadow-2xl border border-slate-800 mb-4">
              <video
                src={video.videoUrl}
                controls
                autoPlay
                playsInline
                className="w-full h-full object-contain"
                poster={video.thumbnailUrl}
              />
            </div>

            {/* Video Title & Info */}
            <div className="mb-6">
              <div className="flex items-center gap-2 text-xs text-rose-400 font-semibold mb-1">
                <span>{video.categorySlug.toUpperCase()}</span>
                <span>•</span>
                <span className="flex items-center gap-1">
                  <Eye className="w-3.5 h-3.5" />
                  {video.viewCount} views
                </span>
              </div>
              <h1 className="text-xl sm:text-2xl font-bold text-white mb-3">{video.title}</h1>

              {/* Action Buttons Bar */}
              <div className="flex flex-wrap items-center justify-between gap-4 py-3 border-y border-slate-800 mb-4">
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => navigate(`/videos/creator/${video.uploaderNickname}`)}
                    className="flex items-center gap-2.5 text-left group cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-full bg-rose-950 border border-rose-800 flex items-center justify-center text-rose-300 font-bold text-sm">
                      {video.uploaderNickname.charAt(0).toUpperCase()}
                    </div>
                    <div>
                      <span className="font-bold text-sm text-white group-hover:text-rose-400 transition-colors block">
                        {video.uploaderNickname}
                      </span>
                      <span className="text-[10px] text-slate-400">Verified Creator</span>
                    </div>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={handleLike}
                    className={`px-4 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 transition-all cursor-pointer ${
                      hasLiked
                        ? 'bg-rose-600 text-white shadow-md shadow-rose-900/40'
                        : 'bg-[#121c2e] hover:bg-[#1a2742] text-slate-300 border border-slate-800'
                    }`}
                  >
                    <ThumbsUp className="w-4 h-4" />
                    <span>{likesCount}</span>
                  </button>
                  <button
                    onClick={handleShare}
                    className="px-4 py-2 rounded-xl bg-[#121c2e] hover:bg-[#1a2742] text-slate-300 border border-slate-800 text-xs font-semibold flex items-center gap-2 transition-all cursor-pointer"
                  >
                    {copiedLink ? <Check className="w-4 h-4 text-emerald-400" /> : <Share2 className="w-4 h-4" />}
                    <span>{copiedLink ? 'Copied Link!' : 'Share'}</span>
                  </button>
                  <button
                    onClick={() => setShowReportModal(true)}
                    className="p-2 rounded-xl bg-[#121c2e] hover:bg-rose-950/40 text-slate-400 hover:text-rose-400 border border-slate-800 transition-colors cursor-pointer"
                    title="Report Video"
                  >
                    <AlertTriangle className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Description Box */}
              <div className="p-4 bg-[#101828] border border-slate-800 rounded-xl text-sm text-slate-300 leading-relaxed">
                <p>{video.description}</p>
                <div className="mt-3 pt-3 border-t border-slate-800 text-xs text-slate-500 flex items-center justify-between">
                  <span>Published on ChatLustora Secure CDN</span>
                  <span>Category: {video.categorySlug}</span>
                </div>
              </div>
            </div>

            {/* VAST Video Ad Placement below description */}
            <HorizontalVastVideoAd />
          </div>

          {/* Sidebar / Related Videos */}
          <div className="lg:col-span-4">
            <h3 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <Video className="w-5 h-5 text-rose-500" />
              <span>Related Videos</span>
            </h3>

            <div className="space-y-4">
              {relatedVideos.map((rel) => (
                <div
                  key={rel.id}
                  onClick={() => navigate(`/videos/watch/${rel.id}`)}
                  className="bg-[#101828] border border-slate-800 hover:border-slate-700 rounded-xl p-3 flex gap-3 cursor-pointer group transition-all"
                >
                  <div className="relative w-32 aspect-video bg-black rounded-lg overflow-hidden shrink-0">
                    <img
                      src={rel.thumbnailUrl}
                      alt={rel.title}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                    />
                    {rel.durationSeconds && (
                      <div className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/80 text-[9px] font-mono text-white">
                        {Math.floor(rel.durationSeconds / 60)}:
                        {String(rel.durationSeconds % 60).padStart(2, '0')}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col justify-between min-w-0 flex-1">
                    <h4 className="font-bold text-xs text-white line-clamp-2 group-hover:text-rose-400 transition-colors">
                      {rel.title}
                    </h4>
                    <div>
                      <span className="text-[11px] text-slate-400 block truncate">{rel.uploaderNickname}</span>
                      <span className="text-[10px] text-rose-500 font-semibold">{rel.viewCount} views</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Report Modal */}
      {showReportModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#101828] border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-white mb-2">Report Video Content</h3>
            <p className="text-xs text-slate-400 mb-4">
              Please select a reason for reporting this video. Our moderation team reviews reports 24/7.
            </p>

            {reportSuccess ? (
              <div className="py-8 text-center">
                <div className="w-12 h-12 rounded-full bg-emerald-950 border border-emerald-800 text-emerald-400 flex items-center justify-center mx-auto mb-3">
                  <Check className="w-6 h-6" />
                </div>
                <h4 className="font-bold text-white text-base">Report Submitted Successfully</h4>
                <p className="text-xs text-slate-400 mt-1">Thank you for helping keep ChatLustora safe.</p>
              </div>
            ) : (
              <form onSubmit={submitReport}>
                <div className="space-y-3 mb-6">
                  {[
                    { id: 'inappropriate', label: 'Inappropriate or adult content violation' },
                    { id: 'harassment', label: 'Harassment or hate speech' },
                    { id: 'copyright', label: 'Copyright infringement' },
                    { id: 'spam', label: 'Spam or misleading information' },
                  ].map((opt) => (
                    <label
                      key={opt.id}
                      className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all ${
                        reportReason === opt.id
                          ? 'bg-rose-950/40 border-rose-800 text-white'
                          : 'bg-[#0b1222] border-slate-800 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="radio"
                        name="reportReason"
                        value={opt.id}
                        checked={reportReason === opt.id}
                        onChange={() => setReportReason(opt.id)}
                        className="text-rose-600 focus:ring-rose-500"
                      />
                      <span className="text-xs font-medium">{opt.label}</span>
                    </label>
                  ))}
                </div>

                <div className="flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setShowReportModal(false)}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-colors cursor-pointer shadow-lg shadow-rose-900/40"
                  >
                    Submit Report
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
