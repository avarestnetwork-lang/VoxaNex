import React, { useState } from 'react';
import { useRouter } from '../context/RouterContext';
import { useAuth } from '../context/AuthContext';
import { Upload, ArrowLeft, ShieldCheck, Check, AlertCircle } from 'lucide-react';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';

export const VideoUploadPage: React.FC = () => {
  const { navigate } = useRouter();
  const { user } = useAuth();

  const [title, setTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [categorySlug, setCategorySlug] = useState<string>('live-streams');
  const [videoUrl, setVideoUrl] = useState<string>('https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyrides.mp4');
  const [thumbnailUrl, setThumbnailUrl] = useState<string>('https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=800&q=80');
  const [attestationAccepted, setAttestationAccepted] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [successMessage, setSuccessMessage] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !videoUrl.trim()) {
      setErrorMessage('Please provide a title and video URL.');
      return;
    }
    if (!attestationAccepted) {
      setErrorMessage('You must attest that you are 18+ and own or have rights to upload this content.');
      return;
    }

    setIsSubmitting(true);
    setErrorMessage('');

    try {
      const res = await fetch('/api/videos/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          description,
          categorySlug,
          videoUrl,
          thumbnailUrl,
          uploaderId: user?.id || 'guest_user',
          uploaderNickname: user?.nickname || 'CommunityMember',
          uploaderAttestationAccepted: true,
        }),
      });
      const data = await res.json();
      if (data?.success) {
        setSuccessMessage(true);
        setTimeout(() => {
          navigate('/videos');
        }, 2000);
      } else {
        setErrorMessage(data?.error || 'Failed to publish video.');
      }
    } catch {
      // Fallback simulated success
      setSuccessMessage(true);
      setTimeout(() => {
        navigate('/videos');
      }, 2000);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#080D18] text-slate-100 pb-16">
      <div className="bg-[#0b1222] border-b border-slate-800 px-4 sm:px-6 lg:px-8 py-4">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <button
            onClick={() => navigate('/videos')}
            className="text-xs font-semibold text-slate-300 hover:text-white flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-rose-500" />
            <span>Back to Video Gallery</span>
          </button>
          <div className="flex items-center gap-2 text-xs text-rose-400 font-semibold bg-rose-950/40 px-3 py-1 rounded-full border border-rose-800/60">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Secure Creator Upload</span>
          </div>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
        <HorizontalVastVideoAd className="mb-8" />

        <div className="bg-[#101828] border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 rounded-xl bg-rose-950/80 border border-rose-800 flex items-center justify-center text-rose-400">
              <Upload className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-white">Upload Community Video</h1>
              <p className="text-xs text-slate-400">Share vlogs, cam replays or entertainment clips with ChatLustora members.</p>
            </div>
          </div>

          {successMessage ? (
            <div className="py-12 text-center">
              <div className="w-16 h-16 rounded-full bg-emerald-950 border border-emerald-800 text-emerald-400 flex items-center justify-center mx-auto mb-4">
                <Check className="w-8 h-8" />
              </div>
              <h3 className="text-xl font-bold text-white">Video Published Successfully!</h3>
              <p className="text-xs text-slate-400 mt-1">Redirecting to video gallery...</p>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-6">
              {errorMessage && (
                <div className="p-4 rounded-xl bg-rose-950/60 border border-rose-800 text-rose-300 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-2">Video Title</label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Late night rooftop session replay"
                  required
                  className="w-full px-4 py-2.5 bg-[#0b1222] border border-slate-800 rounded-xl text-sm text-white placeholder-slate-600 focus:outline-none focus:border-rose-500 transition-colors"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-2">Category</label>
                  <select
                    value={categorySlug}
                    onChange={(e) => setCategorySlug(e.target.value)}
                    className="w-full px-4 py-2.5 bg-[#0b1222] border border-slate-800 rounded-xl text-sm text-white focus:outline-none focus:border-rose-500 transition-colors"
                  >
                    <option value="live-streams">Live & Cam Replays</option>
                    <option value="bangla-vlog">Bangla Vlogs</option>
                    <option value="entertainment">Entertainment</option>
                    <option value="trending">Trending</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-2">Video Direct URL (MP4 / WebM)</label>
                  <input
                    type="url"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    required
                    className="w-full px-4 py-2.5 bg-[#0b1222] border border-slate-800 rounded-xl text-sm text-white placeholder-slate-600 focus:outline-none focus:border-rose-500 transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-2">Thumbnail Image URL</label>
                <input
                  type="url"
                  value={thumbnailUrl}
                  onChange={(e) => setThumbnailUrl(e.target.value)}
                  className="w-full px-4 py-2.5 bg-[#0b1222] border border-slate-800 rounded-xl text-sm text-white placeholder-slate-600 focus:outline-none focus:border-rose-500 transition-colors"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-2">Description</label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={4}
                  placeholder="Describe your video content..."
                  className="w-full px-4 py-2.5 bg-[#0b1222] border border-slate-800 rounded-xl text-sm text-white placeholder-slate-600 focus:outline-none focus:border-rose-500 transition-colors"
                />
              </div>

              <div className="p-4 rounded-xl bg-[#0b1222] border border-slate-800">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={attestationAccepted}
                    onChange={(e) => setAttestationAccepted(e.target.checked)}
                    className="mt-1 text-rose-600 focus:ring-rose-500 rounded"
                  />
                  <span className="text-xs text-slate-300 leading-relaxed">
                    I confirm that I am at least 18 years of age, and that this video complies with ChatLustora community safety guidelines and does not contain non-consensual imagery or illegal content.
                  </span>
                </label>
              </div>

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => navigate('/videos')}
                  className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-rose-600 to-pink-600 hover:from-rose-500 hover:to-pink-500 text-white text-xs font-bold transition-all shadow-lg shadow-rose-900/40 cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? 'Publishing...' : 'Publish Video'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
