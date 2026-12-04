import React, { useState, useEffect, useCallback } from 'react';
import {
  CheckCircle2,
  XCircle,
  Ban,
  Flame,
  Star,
  Flag,
  Settings,
  Video as VideoIcon,
  ShieldAlert,
  Play,
} from 'lucide-react';
import { adminControlService } from '../../services/adminControlService';
import { EXOCLICK_CONFIG } from '../../config/adsConfig';

interface AdminVideosSectionProps {
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

export const AdminVideosSection: React.FC<AdminVideosSectionProps> = ({
  onUnauthorized,
  onFeedback,
}) => {
  const [tab, setTab] = useState<'all' | 'pending_review' | 'published' | 'rejected' | 'takedown' | 'reports' | 'ad_settings'>('pending_review');
  const [videos, setVideos] = useState<any[]>([]);
  const [reports, setReports] = useState<any[]>([]);
  const [r2Configured, setR2Configured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [previewVideo, setPreviewVideo] = useState<any | null>(null);
  const [actionModal, setActionModal] = useState<{ mode: 'reject' | 'takedown'; video: any } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [deleteR2OnTakedown, setDeleteR2OnTakedown] = useState(false);

  // VAST & Upload settings
  const [adSettings, setAdSettings] = useState<any>({
    enabled: true,
    vastUrl: EXOCLICK_CONFIG.inStreamVastUrl,
    preRollEnabled: true,
    midRollEnabled: false,
    midRollDelaySeconds: 120,
    postRollEnabled: false,
    skipSeconds: 5,
    frequency: 'every_video',
    maxUploadSizeMb: 100,
    maxVideoDurationSeconds: 1800,
  });
  const [savingSettings, setSavingSettings] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    if (tab === 'reports') {
      const res = await adminControlService.listVideoReports();
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) setError(res.error || 'Failed to load video reports.');
      else setReports(res.data?.reports || []);
    } else if (tab === 'ad_settings') {
      const res = await adminControlService.getVideoAdSettings();
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) setError(res.error || 'Failed to load VAST ad settings.');
      else if (res.data?.settings) setAdSettings(res.data.settings);
    } else {
      const res = await adminControlService.listVideos(tab);
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) {
        setError(res.error || 'Failed to load videos.');
      } else {
        setVideos(res.data?.videos || []);
        setR2Configured(Boolean(res.data?.r2Configured));
      }
    }
    setLoading(false);
  }, [tab, onUnauthorized]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleApprove = async (videoId: string) => {
    setBusyId(videoId);
    const res = await adminControlService.approveVideo(videoId);
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to approve video.');
      return;
    }
    onFeedback('success', 'Video approved and published to public catalog.');
    loadData();
  };

  const handleToggleFlag = async (video: any, field: 'isFeatured' | 'isTrending') => {
    setBusyId(video.id);
    const res = await adminControlService.updateVideo(video.id, {
      [field]: !video[field],
    });
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to update video flags.');
      return;
    }
    onFeedback('success', `Updated ${field === 'isFeatured' ? 'Featured' : 'Trending'} status.`);
    loadData();
  };

  const submitRejectOrTakedown = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionModal || actionReason.trim().length < 3) return;
    setBusyId(actionModal.video.id);
    const res =
      actionModal.mode === 'reject'
        ? await adminControlService.rejectVideo(actionModal.video.id, actionReason.trim())
        : await adminControlService.takedownVideo(actionModal.video.id, actionReason.trim(), deleteR2OnTakedown);
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || `Failed to ${actionModal.mode} video.`);
      return;
    }
    onFeedback(
      'success',
      actionModal.mode === 'reject'
        ? 'Video rejected and removed from queue.'
        : `Video taken down${res.data && 'r2Deleted' in res.data && res.data.r2Deleted ? ' and R2 media object purged' : ''}.`
    );
    setActionModal(null);
    setActionReason('');
    setDeleteR2OnTakedown(false);
    loadData();
  };

  const handleResolveReport = async (reportId: string, status: 'resolved' | 'dismissed') => {
    setBusyId(reportId);
    const res = await adminControlService.resolveVideoReport(reportId, status);
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to update report.');
      return;
    }
    onFeedback('success', `Report marked as ${status}.`);
    loadData();
  };

  const handleSaveAdSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    const res = await adminControlService.updateVideoAdSettings(adSettings);
    setSavingSettings(false);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to save VAST settings.');
      return;
    }
    if (res.data?.settings) setAdSettings(res.data.settings);
    onFeedback('success', 'VAST Ad configuration & upload limits updated and audit logged.');
  };

  const tabs = [
    { id: 'pending_review', label: 'Pending Review' },
    { id: 'published', label: 'Published' },
    { id: 'rejected', label: 'Rejected' },
    { id: 'takedown', label: 'Takedown' },
    { id: 'all', label: 'All Videos' },
    { id: 'reports', label: 'Video Reports' },
    { id: 'ad_settings', label: 'VAST Ad Settings' },
  ] as const;

  return (
    <div className="space-y-6">
      {/* Status Banner if R2 missing */}
      {r2Configured === false && tab !== 'reports' && tab !== 'ad_settings' && (
        <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-800/70 text-amber-200 text-xs flex items-center gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0" />
          <div>
            <strong>Private R2 Video Credentials Unconfigured:</strong> Playback preview and signed R2 upload/streaming require{' '}
            <code className="font-mono">VIDEO_R2_ACCOUNT_ID</code>,{' '}
            <code className="font-mono">VIDEO_R2_BUCKET_NAME</code>,{' '}
            <code className="font-mono">VIDEO_R2_ACCESS_KEY_ID</code>, and{' '}
            <code className="font-mono">VIDEO_R2_SECRET_ACCESS_KEY</code> in Worker secrets.
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-3">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
              tab === t.id
                ? 'bg-violet-600 text-white'
                : 'bg-[#0D1526] text-slate-300 hover:bg-slate-800 border border-slate-800'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-800 text-rose-200 text-xs">
          {error}
        </div>
      )}

      {loading ? (
        <div className="py-12 text-center text-xs text-slate-400">Loading video governance data...</div>
      ) : tab === 'ad_settings' ? (
        <form
          onSubmit={handleSaveAdSettings}
          className="bg-[#0B1120] border border-slate-800 rounded-xl p-6 space-y-5 max-w-3xl"
        >
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-800">
            <Settings className="w-5 h-5 text-violet-400" />
            <div>
              <h2 className="text-sm font-bold text-white">In-Stream VAST & Video Upload Configuration</h2>
              <p className="text-xs text-slate-400">
                ExoClick verified zone 6119832 (<code className="font-mono">https://s.magsrv.com/v1/vast.php?idz=6119832</code>).
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between p-3 rounded-lg bg-[#0D1526] border border-slate-800">
            <div>
              <div className="text-xs font-bold text-white">Enable In-Stream VAST Video Ads</div>
              <div className="text-[11px] text-slate-400">Applies only on Video Platform watch player with user cookie consent</div>
            </div>
            <input
              type="checkbox"
              checked={Boolean(adSettings.enabled)}
              onChange={(e) => setAdSettings({ ...adSettings, enabled: e.target.checked })}
              className="w-4 h-4 accent-violet-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1.5">VAST Tag Endpoint (HTTPS)</label>
            <input
              type="url"
              required={Boolean(adSettings.enabled)}
              value={adSettings.vastUrl || ''}
              onChange={(e) => setAdSettings({ ...adSettings, vastUrl: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs font-mono text-white"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="flex items-center gap-2 p-3 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(adSettings.preRollEnabled)}
                onChange={(e) => setAdSettings({ ...adSettings, preRollEnabled: e.target.checked })}
              />
              <span>Pre-roll Ad</span>
            </label>
            <label className="flex items-center gap-2 p-3 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(adSettings.midRollEnabled)}
                onChange={(e) => setAdSettings({ ...adSettings, midRollEnabled: e.target.checked })}
              />
              <span>Mid-roll Ad</span>
            </label>
            <label className="flex items-center gap-2 p-3 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(adSettings.postRollEnabled)}
                onChange={(e) => setAdSettings({ ...adSettings, postRollEnabled: e.target.checked })}
              />
              <span>Post-roll Ad</span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Skip After (sec)</label>
              <input
                type="number"
                min={0}
                max={30}
                value={adSettings.skipSeconds ?? 5}
                onChange={(e) => setAdSettings({ ...adSettings, skipSeconds: Number(e.target.value) })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Mid-Roll Delay (sec)</label>
              <input
                type="number"
                min={15}
                max={3600}
                value={adSettings.midRollDelaySeconds ?? 120}
                onChange={(e) => setAdSettings({ ...adSettings, midRollDelaySeconds: Number(e.target.value) })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Frequency</label>
              <select
                value={adSettings.frequency || 'every_video'}
                onChange={(e) => setAdSettings({ ...adSettings, frequency: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              >
                <option value="every_video">Every Video</option>
                <option value="every_two_videos">Every 2 Videos</option>
                <option value="once_per_session">Once Per Session</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Max Upload (MB)</label>
              <input
                type="number"
                min={5}
                max={100}
                value={adSettings.maxUploadSizeMb ?? 100}
                onChange={(e) => setAdSettings({ ...adSettings, maxUploadSizeMb: Number(e.target.value) })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>
          </div>

          <div className="pt-2">
            <button
              type="submit"
              disabled={savingSettings}
              className="px-5 py-2.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {savingSettings ? 'Saving...' : 'Save VAST & Upload Configuration'}
            </button>
          </div>
        </form>
      ) : tab === 'reports' ? (
        reports.length === 0 ? (
          <div className="p-10 text-center bg-[#0B1120] border border-slate-800 rounded-xl text-xs text-slate-400">
            No video abuse reports submitted.
          </div>
        ) : (
          <div className="space-y-3">
            {reports.map((rep) => (
              <div
                key={rep.id}
                className="p-4 rounded-xl bg-[#0B1120] border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-xs">
                    <Flag className="w-3.5 h-3.5 text-rose-400" />
                    <span className="font-bold text-white uppercase">{rep.reason}</span>
                    <span className="px-2 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-slate-300">
                      {rep.status}
                    </span>
                  </div>
                  <div className="text-xs text-slate-300">
                    Video: <span className="font-semibold text-white">{rep.videos?.title || rep.video_id}</span>
                  </div>
                  {rep.details && <div className="text-xs text-slate-400">{rep.details}</div>}
                  <div className="text-[11px] font-mono text-slate-500">
                    Submitted {new Date(rep.created_at).toLocaleString()}
                  </div>
                </div>
                {rep.status === 'received' && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busyId === rep.id}
                      onClick={() => handleResolveReport(rep.id, 'resolved')}
                      className="px-3 py-1.5 rounded bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/60 text-emerald-200 text-xs font-semibold cursor-pointer"
                    >
                      Mark Resolved
                    </button>
                    <button
                      type="button"
                      disabled={busyId === rep.id}
                      onClick={() => handleResolveReport(rep.id, 'dismissed')}
                      className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )
      ) : videos.length === 0 ? (
        <div className="p-10 text-center bg-[#0B1120] border border-slate-800 rounded-xl text-xs text-slate-400">
          No videos in <span className="font-mono text-white">{tab}</span> queue.
        </div>
      ) : (
        <div className="space-y-3">
          {videos.map((v) => (
            <div
              key={v.id}
              className="p-4 rounded-xl bg-[#0B1120] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
            >
              <div className="flex items-start gap-3.5 min-w-0">
                <div className="w-28 aspect-video rounded-lg bg-slate-900 border border-slate-800 overflow-hidden shrink-0 flex items-center justify-center">
                  {v.thumbnailUrl ? (
                    <img src={v.thumbnailUrl} alt={v.title} className="w-full h-full object-cover" />
                  ) : (
                    <VideoIcon className="w-5 h-5 text-slate-600" />
                  )}
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-sm text-white truncate">{v.title}</span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                        v.status === 'published'
                          ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/60'
                          : v.status === 'pending_review'
                          ? 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
                          : 'bg-rose-950/70 text-rose-300 border border-rose-800/60'
                      }`}
                    >
                      {v.status}
                    </span>
                  </div>
                  <div className="text-xs text-slate-400">
                    Creator: <span className="text-slate-200">{v.uploaderNickname}</span> · Category:{' '}
                    <span className="text-slate-200">{v.categorySlug}</span> · Views: {v.viewCount}
                  </div>
                  {v.moderationReason && (
                    <div className="text-xs text-rose-300">Note: {v.moderationReason}</div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {v.videoUrl && (
                  <button
                    type="button"
                    onClick={() => setPreviewVideo(v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Preview</span>
                  </button>
                )}

                {v.status !== 'published' && (
                  <button
                    type="button"
                    disabled={busyId === v.id}
                    onClick={() => handleApprove(v.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/60 text-emerald-200 text-xs font-semibold cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Approve & Publish</span>
                  </button>
                )}

                {v.status === 'pending_review' && (
                  <button
                    type="button"
                    disabled={busyId === v.id}
                    onClick={() => {
                      setActionModal({ mode: 'reject', video: v });
                      setActionReason('');
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-amber-950/70 hover:bg-amber-900 border border-amber-700/60 text-amber-200 text-xs font-semibold cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>Reject</span>
                  </button>
                )}

                {v.status === 'published' && (
                  <>
                    <button
                      type="button"
                      disabled={busyId === v.id}
                      onClick={() => handleToggleFlag(v, 'isTrending')}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-semibold border cursor-pointer ${
                        v.isTrending
                          ? 'bg-orange-600/20 border-orange-500/50 text-orange-300'
                          : 'bg-slate-900 border-slate-700 text-slate-400'
                      }`}
                    >
                      <Flame className="w-3.5 h-3.5" />
                      <span>Trending</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === v.id}
                      onClick={() => handleToggleFlag(v, 'isFeatured')}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-semibold border cursor-pointer ${
                        v.isFeatured
                          ? 'bg-violet-600/20 border-violet-500/50 text-violet-300'
                          : 'bg-slate-900 border-slate-700 text-slate-400'
                      }`}
                    >
                      <Star className="w-3.5 h-3.5" />
                      <span>Featured</span>
                    </button>
                  </>
                )}

                {v.status !== 'takedown' && (
                  <button
                    type="button"
                    disabled={busyId === v.id}
                    onClick={() => {
                      setActionModal({ mode: 'takedown', video: v });
                      setActionReason('');
                      setDeleteR2OnTakedown(false);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-700/60 text-rose-200 text-xs font-semibold cursor-pointer"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    <span>Takedown</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Video Preview Modal */}
      {previewVideo && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-[#0B1120] border border-slate-800 rounded-2xl max-w-2xl w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white truncate">{previewVideo.title}</h3>
              <button
                type="button"
                onClick={() => setPreviewVideo(null)}
                className="text-xs text-slate-400 hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>
            <video
              src={previewVideo.videoUrl}
              controls
              playsInline
              className="w-full aspect-video rounded-xl bg-black"
            />
          </div>
        </div>
      )}

      {/* Reject / Takedown Reason Modal */}
      {actionModal && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
          <form
            onSubmit={submitRejectOrTakedown}
            className="bg-[#0B1120] border border-slate-800 rounded-2xl max-w-md w-full p-6 space-y-4"
          >
            <h3 className="text-base font-bold text-white">
              {actionModal.mode === 'reject' ? 'Reject Video Submission' : 'Take Down Published Video'}
            </h3>
            <p className="text-xs text-slate-400">{actionModal.video.title}</p>
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Moderation Reason (required for audit log)
              </label>
              <textarea
                required
                minLength={3}
                rows={3}
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                placeholder="Provide clear moderation justification..."
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>
            {actionModal.mode === 'takedown' && (
              <label className="flex items-center gap-2 text-xs text-rose-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteR2OnTakedown}
                  onChange={(e) => setDeleteR2OnTakedown(e.target.checked)}
                />
                <span>Also permanently purge video object from Cloudflare R2</span>
              </label>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setActionModal(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyId === actionModal.video.id}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer"
              >
                Confirm {actionModal.mode === 'reject' ? 'Rejection' : 'Takedown'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
