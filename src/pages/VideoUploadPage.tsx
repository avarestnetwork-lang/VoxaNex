import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Clock,
  FileVideo,
  Image as ImageIcon,
  Plus,
  ShieldCheck,
  Tag as TagIcon,
  Upload,
  X,
} from 'lucide-react';
import { useRouter } from '../context/RouterContext';
import { useAuth } from '../context/AuthContext';
import type { VideoCategory, VideoItem, VideoTag } from '../types';
import { videoPlatformService } from '../services/videoPlatformService';
import { validateMediaFileMetadata } from '../lib/mediaValidation';
import { VideoDashboardShell } from '../components/video/VideoDashboardShell';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { SEOHead } from '../components/common/SEOHead';

function normalizeTagSlugClient(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

async function captureVideoThumbnailFrame(file: File): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const cleanup = () => {
      URL.revokeObjectURL(objectUrl);
    };

    const failTimer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, 3500);

    video.onloadeddata = () => {
      video.currentTime = Math.min(0.8, (video.duration || 1) / 2);
    };

    video.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          clearTimeout(failTimer);
          cleanup();
          resolve(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => {
            clearTimeout(failTimer);
            cleanup();
            resolve(blob || null);
          },
          'image/jpeg',
          0.82
        );
      } catch {
        clearTimeout(failTimer);
        cleanup();
        resolve(null);
      }
    };

    video.onerror = () => {
      clearTimeout(failTimer);
      cleanup();
      resolve(null);
    };

    video.src = objectUrl;
  });
}

async function readVideoDurationSeconds(file: File): Promise<number> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return 0;
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    const timer = setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
      resolve(0);
    }, 2500);
    video.onloadedmetadata = () => {
      clearTimeout(timer);
      const sec = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
      URL.revokeObjectURL(objectUrl);
      resolve(sec);
    };
    video.onerror = () => {
      clearTimeout(timer);
      URL.revokeObjectURL(objectUrl);
      resolve(0);
    };
    video.src = objectUrl;
  });
}

export const VideoUploadPage: React.FC = () => {
  const { navigate } = useRouter();
  const { user, hasActiveSession, is18Verified, ageDeclarationAccepted, confirmAgeDeclaration } = useAuth();
  const hasAdultDeclaration = Boolean(
    is18Verified || user?.is18Verified || ageDeclarationAccepted || user?.ageDeclarationAccepted
  );

  const [categories, setCategories] = useState<VideoCategory[]>([]);
  const [suggestedTags, setSuggestedTags] = useState<VideoTag[]>([]);
  const [maxUploadMb, setMaxUploadMb] = useState<number>(100);
  const [myUploads, setMyUploads] = useState<Array<VideoItem & { moderationReason?: string }>>([]);

  const [title, setTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [categorySlug, setCategorySlug] = useState<string>('entertainment');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [customTagInput, setCustomTagInput] = useState<string>('');
  const [isShort, setIsShort] = useState<boolean>(false);
  const [visibility, setVisibility] = useState<'public' | 'unlisted'>('public');
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [thumbnailFile, setThumbnailFile] = useState<File | null>(null);
  const [detectedDurationSec, setDetectedDurationSec] = useState<number>(0);
  const [attestationAccepted, setAttestationAccepted] = useState<boolean>(false);

  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submittedVideo, setSubmittedVideo] = useState<VideoItem | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [isConfirmingAge, setIsConfirmingAge] = useState<boolean>(false);
  const [ageConfirmationError, setAgeConfirmationError] = useState<string>('');

  const handleConfirmAgeDeclaration = async () => {
    setAgeConfirmationError('');
    setErrorMessage('');
    if (!confirmAgeDeclaration) {
      setAgeConfirmationError('Unable to confirm 18+ age declaration right now. Please refresh and try again.');
      return;
    }
    setIsConfirmingAge(true);
    try {
      const res = await confirmAgeDeclaration(true);
      if (!res.success) {
        setAgeConfirmationError(
          res.error || 'Failed to confirm 18+ age declaration. Please try again.'
        );
      }
    } catch {
      setAgeConfirmationError('Failed to confirm 18+ age declaration. Please try again.');
    } finally {
      setIsConfirmingAge(false);
    }
  };

  const loadContextData = async () => {
    const [catRes, tagRes, adRes] = await Promise.all([
      videoPlatformService.listCategories(),
      videoPlatformService.listTags(),
      videoPlatformService.getAdSettings(),
    ]);
    if (catRes.ok && catRes.data?.categories && catRes.data.categories.length > 0) {
      const selectable = catRes.data.categories.filter((c) => c.slug !== 'trending');
      setCategories(selectable);
      if (selectable.length > 0 && !selectable.some((c) => c.slug === categorySlug)) {
        setCategorySlug(selectable[0].slug);
      }
    }
    if (tagRes.ok && tagRes.data?.tags) {
      setSuggestedTags(tagRes.data.tags);
    }
    if (adRes.ok && adRes.data?.settings?.maxUploadSizeMb) {
      setMaxUploadMb(adRes.data.settings.maxUploadSizeMb);
    }
    if (hasActiveSession) {
      const myRes = await videoPlatformService.listMyUploads();
      if (myRes.ok && myRes.data?.videos) {
        setMyUploads(myRes.data.videos);
      }
    }
  };

  useEffect(() => {
    loadContextData();
  }, [hasActiveSession]);

  const handleVideoFileChange = async (file: File | null) => {
    setErrorMessage('');
    if (!file) {
      setVideoFile(null);
      setDetectedDurationSec(0);
      return;
    }
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (ext !== 'mp4' && ext !== 'webm') {
      setErrorMessage('Only MP4 (.mp4) and WebM (.webm) video files are supported.');
      setVideoFile(null);
      return;
    }
    if (file.size <= 0 || file.size > maxUploadMb * 1024 * 1024) {
      setErrorMessage(`Video size must be greater than 0 bytes and under ${maxUploadMb} MB.`);
      setVideoFile(null);
      return;
    }
    setVideoFile(file);
    const dur = await readVideoDurationSeconds(file);
    setDetectedDurationSec(dur);
    if (dur > 0 && dur <= 60) {
      setIsShort(true);
    }
  };

  const handleThumbChange = (file: File | null) => {
    setErrorMessage('');
    if (!file) {
      setThumbnailFile(null);
      return;
    }
    const check = validateMediaFileMetadata({
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type,
      imageOnly: true,
    });
    if (!check.valid || check.canonicalMime === 'image/gif') {
      setErrorMessage('Thumbnail must be a valid JPEG, PNG, or WebP image (max 5 MB).');
      setThumbnailFile(null);
      return;
    }
    setThumbnailFile(file);
  };

  const toggleTag = (slug: string) => {
    const clean = normalizeTagSlugClient(slug);
    if (!clean) return;
    setSelectedTags((prev) => {
      if (prev.includes(clean)) return prev.filter((t) => t !== clean);
      if (prev.length >= 12) return prev;
      return [...prev, clean];
    });
  };

  const handleAddCustomTag = () => {
    const clean = normalizeTagSlugClient(customTagInput);
    if (!clean) return;
    if (!selectedTags.includes(clean) && selectedTags.length < 12) {
      setSelectedTags((prev) => [...prev, clean]);
    }
    setCustomTagInput('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');

    if (!videoFile) {
      setErrorMessage('Please select an MP4 or WebM video file to upload.');
      return;
    }
    if (title.trim().length < 3) {
      setErrorMessage('Video title must be at least 3 characters.');
      return;
    }
    if (!attestationAccepted) {
      setErrorMessage('You must confirm you are 18+ and hold rights to upload this content.');
      return;
    }

    setIsSubmitting(true);
    setUploadProgress(5);

    let effectiveThumb: File | Blob | null = thumbnailFile;
    if (!effectiveThumb) {
      effectiveThumb = await captureVideoThumbnailFrame(videoFile);
    }

    const res = await videoPlatformService.uploadVideo({
      file: videoFile,
      thumbnailFile: effectiveThumb,
      title,
      description,
      categorySlug,
      tags: selectedTags,
      isShort,
      visibility,
      durationSeconds: detectedDurationSec,
      uploaderAttestationAccepted: attestationAccepted,
      onProgress: (pct) => setUploadProgress(pct),
    });

    setIsSubmitting(false);

    if (!res.ok || !res.data?.video) {
      setUploadProgress(0);
      setErrorMessage(res.error || 'Video upload failed.');
      return;
    }

    setSubmittedVideo(res.data.video);
    setTitle('');
    setDescription('');
    setSelectedTags([]);
    setIsShort(false);
    setVideoFile(null);
    setThumbnailFile(null);
    setAttestationAccepted(false);
    setUploadProgress(100);
    loadContextData();
  };

  return (
    <VideoDashboardShell activeNavId="upload" categories={categories}>
      <SEOHead
        title="Upload Video"
        canonicalPath="/videos/upload"
        noindex={true}
        faviconHref="/video-favicon.svg"
      />

      <div className="max-w-3xl mx-auto space-y-6">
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
            <span>Private R2 Upload · Admin Moderated</span>
          </div>
        </div>

        <HorizontalVastVideoAd />

        {!hasActiveSession ? (
          <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-8 text-center space-y-4">
            <ShieldCheck className="w-12 h-12 text-[#ED1670] mx-auto" />
            <h1 className="text-xl font-bold text-white">Sign In or Use an 18+ Guest Session to Upload</h1>
            <p className="text-xs text-[#9CA3B5] max-w-md mx-auto">
              Only Registered Members and 18+ declared Guest accounts can upload videos to ChatLustora. All submissions require Administrator approval before publishing.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => navigate('/user/login')}
                className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer"
              >
                Member Login
              </button>
              <button
                type="button"
                onClick={() => navigate('/user/guest-entry')}
                className="px-5 py-2.5 rounded-xl bg-[#1A1D27] border border-[#2A2E3D] text-white text-xs font-semibold cursor-pointer"
              >
                18+ Guest Entry
              </button>
            </div>
          </div>
        ) : !hasAdultDeclaration ? (
          <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-8 text-center space-y-4">
            <ShieldCheck className="w-12 h-12 text-[#ED1670] mx-auto" />
            <h1 className="text-xl font-bold text-white">18+ Age Confirmation Required</h1>
            <p className="text-xs text-[#9CA3B5] max-w-md mx-auto">
              Confirm via self-declaration that you are at least 18 years old to unlock Video Platform uploads.
            </p>
            {ageConfirmationError && (
              <div
                role="alert"
                className="max-w-md mx-auto p-3.5 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center gap-2 text-left"
              >
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{ageConfirmationError}</span>
              </div>
            )}
            <button
              type="button"
              disabled={isConfirmingAge}
              onClick={handleConfirmAgeDeclaration}
              className="px-5 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {isConfirmingAge ? 'Confirming 18+ Declaration...' : 'Confirm I Am 18+ (Self-Declaration)'}
            </button>
          </div>
        ) : (
          <div className="bg-[#111319] border border-[#1F222C] rounded-2xl p-6 sm:p-8 shadow-2xl">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-[#24121E] border border-[#ED1670]/40 flex items-center justify-center text-[#FF5FA2]">
                <Upload className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-white">Upload Community Video</h1>
                <p className="text-xs text-[#8E93A4]">
                  MP4 or WebM up to {maxUploadMb} MB · Saved to private storage in{' '}
                  <code className="text-[#FF5FA2]">pending_review</code> status.
                </p>
              </div>
            </div>

            {submittedVideo ? (
              <div className="py-10 text-center space-y-3">
                <div className="w-14 h-14 rounded-full bg-amber-950/70 border border-amber-700 text-amber-300 flex items-center justify-center mx-auto">
                  <Clock className="w-7 h-7" />
                </div>
                <h3 className="text-lg font-bold text-white">Uploaded — Pending Admin Review</h3>
                <p className="text-xs text-[#9CA3B5] max-w-md mx-auto">
                  Your video <strong className="text-white">{submittedVideo.title}</strong> is stored privately in{' '}
                  <code className="text-amber-300">pending_review</code> status and will appear publicly once approved by an Administrator.
                </p>
                <div className="flex items-center justify-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setSubmittedVideo(null)}
                    className="px-4 py-2 rounded-xl bg-[#1A1D27] text-white text-xs font-semibold cursor-pointer"
                  >
                    Upload Another
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/videos')}
                    className="px-4 py-2 rounded-xl bg-[#ED1670] text-white text-xs font-bold cursor-pointer"
                  >
                    Return to Video Hub
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-5">
                {errorMessage && (
                  <div className="p-3.5 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{errorMessage}</span>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">
                    Video File (MP4 or WebM, max {maxUploadMb} MB)
                  </label>
                  <label className="flex flex-col items-center justify-center gap-2 p-6 rounded-xl bg-[#0B0D12] border border-dashed border-[#2C3140] hover:border-[#ED1670] transition-colors cursor-pointer text-center">
                    <FileVideo className="w-7 h-7 text-[#ED1670]" />
                    <span className="text-xs font-semibold text-white">
                      {videoFile ? videoFile.name : 'Click to select MP4 or WebM file'}
                    </span>
                    <span className="text-[11px] text-[#8E93A4]">
                      {videoFile
                        ? `${(videoFile.size / (1024 * 1024)).toFixed(2)} MB${detectedDurationSec ? ` · ${detectedDurationSec}s` : ''}`
                        : 'Binary magic-byte verification enforced server-side'}
                    </span>
                    <input
                      type="file"
                      accept=".mp4,.webm,video/mp4,video/webm"
                      onChange={(e) => handleVideoFileChange(e.target.files?.[0] || null)}
                      className="hidden"
                    />
                  </label>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">Title</label>
                  <input
                    type="text"
                    required
                    minLength={3}
                    maxLength={128}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Enter descriptive video title..."
                    className="w-full px-4 py-2.5 bg-[#0B0D12] border border-[#242836] rounded-xl text-sm text-white placeholder-[#5D6274] focus:outline-none focus:border-[#ED1670]"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">Category</label>
                    <select
                      value={categorySlug}
                      onChange={(e) => setCategorySlug(e.target.value)}
                      className="w-full px-4 py-2.5 bg-[#0B0D12] border border-[#242836] rounded-xl text-sm text-white focus:outline-none focus:border-[#ED1670]"
                    >
                      {(categories.length > 0
                        ? categories
                        : [
                            { slug: 'entertainment', name: { en: 'Entertainment', bn: 'বিনোদন' } },
                            { slug: 'deshi-culture', name: { en: 'Deshi Culture', bn: 'দেশি সংস্কৃতি' } },
                            { slug: 'live-streams', name: { en: 'Live & Cam Replays', bn: 'লাইভ' } },
                            { slug: 'lifestyle', name: { en: 'Vlogs & Lifestyle', bn: 'ভ্লগ' } },
                            { slug: 'gaming', name: { en: 'Gaming', bn: 'গেমিং' } },
                          ]
                      ).map((c) => (
                        <option key={c.slug} value={c.slug}>
                          {c.name.en}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">Visibility (after approval)</label>
                    <select
                      value={visibility}
                      onChange={(e) => setVisibility(e.target.value as 'public' | 'unlisted')}
                      className="w-full px-4 py-2.5 bg-[#0B0D12] border border-[#242836] rounded-xl text-sm text-white focus:outline-none focus:border-[#ED1670]"
                    >
                      <option value="public">Public Video Hub</option>
                      <option value="unlisted">Unlisted (Direct Link Only)</option>
                    </select>
                  </div>
                </div>

                {/* Multi-tag selector & custom hashtag input */}
                <div className="space-y-2.5">
                  <label className="block text-xs font-semibold text-[#C5C9D6] flex items-center gap-1.5">
                    <TagIcon className="w-3.5 h-3.5 text-[#ED1670]" />
                    <span>Video Tags (up to 12 #tags)</span>
                  </label>

                  {selectedTags.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedTags.map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#ED1670]/20 border border-[#ED1670]/50 text-[#FF5FA2] text-xs font-semibold"
                        >
                          <span>#{tag}</span>
                          <button
                            type="button"
                            onClick={() => toggleTag(tag)}
                            aria-label={`Remove tag ${tag}`}
                            className="hover:text-white cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={customTagInput}
                      onChange={(e) => setCustomTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',') {
                          e.preventDefault();
                          handleAddCustomTag();
                        }
                      }}
                      placeholder="Add tag (e.g. desi, amateur, bangla)..."
                      className="flex-1 px-3.5 py-2 bg-[#0B0D12] border border-[#242836] rounded-xl text-xs text-white placeholder-[#5D6274] focus:outline-none focus:border-[#ED1670]"
                    />
                    <button
                      type="button"
                      onClick={handleAddCustomTag}
                      className="px-3.5 py-2 rounded-xl bg-[#1A1D27] border border-[#2A2E3D] hover:border-[#ED1670]/60 text-xs font-semibold text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add</span>
                    </button>
                  </div>

                  {suggestedTags.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] text-[#8E93A4]">Suggested:</span>
                      {suggestedTags.slice(0, 12).map((tag) => {
                        const active = selectedTags.includes(tag.slug);
                        return (
                          <button
                            key={tag.slug}
                            type="button"
                            onClick={() => toggleTag(tag.slug)}
                            className={`px-2 py-0.5 rounded-md text-[11px] border cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#ED1670] border-[#ED1670] text-white'
                                : 'bg-[#0B0D12] border-[#242836] text-[#B3B8C8] hover:border-[#ED1670]/50'
                            }`}
                          >
                            #{tag.slug}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Shorts clip toggle */}
                <label className="flex items-center gap-3 p-3 rounded-xl bg-[#0B0D12] border border-[#242836] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isShort}
                    onChange={(e) => setIsShort(e.target.checked)}
                    className="accent-[#ED1670]"
                  />
                  <span className="text-xs text-[#C5C9D6]">
                    Mark as a Short Clip (vertical or under 60 seconds)
                  </span>
                </label>

                <div>
                  <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">
                    Custom Cover Image (optional — auto-captured if omitted)
                  </label>
                  <label className="flex items-center gap-3 px-4 py-2.5 rounded-xl bg-[#0B0D12] border border-[#242836] hover:border-[#ED1670] cursor-pointer text-xs text-[#C5C9D6]">
                    <ImageIcon className="w-4 h-4 text-[#ED1670]" />
                    <span className="truncate">
                      {thumbnailFile ? thumbnailFile.name : 'Choose JPG, PNG, or WebP thumbnail (max 5 MB)'}
                    </span>
                    <input
                      type="file"
                      accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                      onChange={(e) => handleThumbChange(e.target.files?.[0] || null)}
                      className="hidden"
                    />
                  </label>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#C5C9D6] mb-1.5">Description</label>
                  <textarea
                    rows={3}
                    maxLength={2000}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Describe your video..."
                    className="w-full px-4 py-2.5 bg-[#0B0D12] border border-[#242836] rounded-xl text-sm text-white placeholder-[#5D6274] focus:outline-none focus:border-[#ED1670]"
                  />
                </div>

                <label className="flex items-start gap-3 p-4 rounded-xl bg-[#0B0D12] border border-[#242836] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={attestationAccepted}
                    onChange={(e) => setAttestationAccepted(e.target.checked)}
                    className="mt-1 accent-[#ED1670]"
                  />
                  <span className="text-xs text-[#B3B8C8] leading-relaxed">
                    I confirm that I am at least 18 years old, own or hold rights to this video, and that all participants are consenting adults complying with ChatLustora community guidelines.
                  </span>
                </label>

                {isSubmitting && (
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-[#C5C9D6]">
                      <span>Uploading securely to private storage...</span>
                      <span className="tabular-nums">{uploadProgress}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-[#1C202B] overflow-hidden">
                      <div
                        className="h-full bg-[#ED1670] transition-all duration-200"
                        style={{ width: `${uploadProgress}%` }}
                      />
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#1E222D]">
                  <button
                    type="button"
                    onClick={() => navigate('/videos')}
                    className="px-5 py-2.5 rounded-xl bg-[#1A1D27] text-[#C5C9D6] text-xs font-bold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="px-6 py-2.5 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {isSubmitting ? 'Uploading...' : 'Upload for Review'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* Creator Upload Queue Status Table */}
        {hasActiveSession && myUploads.length > 0 && (
          <section className="bg-[#111319] border border-[#1F222C] rounded-2xl p-6 space-y-3">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Check className="w-4 h-4 text-[#ED1670]" />
              <span>Your Submitted Videos</span>
            </h2>
            <div className="space-y-2">
              {myUploads.map((item) => (
                <div
                  key={item.id}
                  className="p-3 rounded-xl bg-[#0B0D12] border border-[#222634] flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div>
                    <div className="font-semibold text-white">{item.title}</div>
                    {item.moderationReason && (
                      <div className="text-[11px] text-rose-300">Note: {item.moderationReason}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`px-2 py-0.5 rounded font-mono text-[10px] uppercase ${
                        item.status === 'published'
                          ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/50'
                          : item.status === 'pending_review'
                          ? 'bg-amber-950/70 text-amber-300 border border-amber-800/50'
                          : 'bg-rose-950/70 text-rose-300 border border-rose-800/50'
                      }`}
                    >
                      {item.status}
                    </span>
                    {item.status === 'published' && (
                      <button
                        type="button"
                        onClick={() => navigate(`/videos/watch/${item.id}`)}
                        className="text-[#ED1670] font-semibold hover:underline cursor-pointer"
                      >
                        Watch
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </VideoDashboardShell>
  );
};
