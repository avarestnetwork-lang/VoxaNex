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
  Pencil,
  FolderOpen,
  Tag as TagIcon,
  Sliders,
  Trash2,
  Plus,
  X,
} from 'lucide-react';
import { adminControlService } from '../../services/adminControlService';
import { EXOCLICK_CONFIG } from '../../config/adsConfig';

interface AdminVideosSectionProps {
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

function normalizeTagSlugAdmin(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export const AdminVideosSection: React.FC<AdminVideosSectionProps> = ({
  onUnauthorized,
  onFeedback,
}) => {
  const [tab, setTab] = useState<
    | 'all'
    | 'pending_review'
    | 'published'
    | 'rejected'
    | 'takedown'
    | 'categories'
    | 'tags'
    | 'platform_settings'
    | 'reports'
    | 'ad_settings'
  >('pending_review');

  const [videos, setVideos] = useState<any[]>([]);
  const [reports, setReports] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [tags, setTags] = useState<any[]>([]);
  const [r2Configured, setR2Configured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [previewVideo, setPreviewVideo] = useState<any | null>(null);
  const [actionModal, setActionModal] = useState<{ mode: 'reject' | 'takedown'; video: any } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [deleteR2OnTakedown, setDeleteR2OnTakedown] = useState(false);

  // Edit Video Modal
  const [editModalVideo, setEditModalVideo] = useState<any | null>(null);
  const [editForm, setEditForm] = useState<{
    title: string;
    description: string;
    categorySlug: string;
    tags: string[];
    newTagInput: string;
    visibility: string;
    status: string;
    isFeatured: boolean;
    isTrending: boolean;
    isShort: boolean;
    seoTitle: string;
    seoMetaDescription: string;
  } | null>(null);

  // Category CRUD state
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newCategorySlug, setNewCategorySlug] = useState('');
  const [newCategoryDesc, setNewCategoryDesc] = useState('');
  const [newCategorySort, setNewCategorySort] = useState<number>(50);
  const [reassignTarget, setReassignTarget] = useState<string>('entertainment');

  // Tag CRUD state
  const [newTagName, setNewTagName] = useState('');
  const [newTagSlug, setNewTagSlug] = useState('');

  // Player & Video SEO settings
  const [platformSettings, setPlatformSettings] = useState<any>({
    seoTitle: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
    seoMetaDescription:
      'Stream free HD adult videos, trending community clips, shorts, and Bangla & Desi creator uploads on ChatLustora.',
    heroH1: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
    heroDescription:
      'Stream free HD adult videos, trending community clips, shorts, and Bangla & Desi creator uploads on ChatLustora.',
    heroCtaLabel: 'Watch Now',
    playbackSpeedEnabled: true,
    pipEnabled: true,
    keyboardShortcutsEnabled: true,
    doubleTapSeekEnabled: true,
    autoPlayNext: false,
  });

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
    } else if (tab === 'platform_settings') {
      const res = await adminControlService.getVideoPlatformSettings();
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) setError(res.error || 'Failed to load Player & Video SEO settings.');
      else if (res.data?.settings) setPlatformSettings(res.data.settings);
    } else if (tab === 'categories') {
      const res = await adminControlService.listVideoCategories();
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) setError(res.error || 'Failed to load categories.');
      else setCategories(res.data?.categories || []);
    } else if (tab === 'tags') {
      const res = await adminControlService.listVideoTags();
      if (res.unauthorized) return onUnauthorized();
      if (!res.ok) setError(res.error || 'Failed to load tags.');
      else setTags(res.data?.tags || []);
    } else {
      const [vidRes, catRes, tagRes] = await Promise.all([
        adminControlService.listVideos(tab),
        adminControlService.listVideoCategories(),
        adminControlService.listVideoTags(),
      ]);
      if (vidRes.unauthorized) return onUnauthorized();
      if (!vidRes.ok) {
        setError(vidRes.error || 'Failed to load videos.');
      } else {
        setVideos(vidRes.data?.videos || []);
        setR2Configured(Boolean(vidRes.data?.r2Configured));
      }
      if (catRes.ok && catRes.data?.categories) setCategories(catRes.data.categories);
      if (tagRes.ok && tagRes.data?.tags) setTags(tagRes.data.tags);
    }
    setLoading(false);
  }, [tab, onUnauthorized]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openEditModal = (v: any) => {
    setEditModalVideo(v);
    setEditForm({
      title: v.title || '',
      description: v.description || '',
      categorySlug: v.categorySlug || 'entertainment',
      tags: Array.isArray(v.tags) ? [...v.tags] : [],
      newTagInput: '',
      visibility: v.visibility || 'public',
      status: v.status || 'pending_review',
      isFeatured: Boolean(v.isFeatured),
      isTrending: Boolean(v.isTrending),
      isShort: Boolean(v.isShort),
      seoTitle: v.seoTitle || '',
      seoMetaDescription: v.seoMetaDescription || '',
    });
  };

  const handleSaveEditVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editModalVideo || !editForm) return;
    setBusyId(editModalVideo.id);
    const res = await adminControlService.updateVideo(editModalVideo.id, {
      title: editForm.title.trim(),
      description: editForm.description,
      categorySlug: editForm.categorySlug,
      tags: editForm.tags,
      visibility: editForm.visibility,
      status: editForm.status as any,
      isFeatured: editForm.isFeatured,
      isTrending: editForm.isTrending,
      isShort: editForm.isShort,
      seoTitle: editForm.seoTitle,
      seoMetaDescription: editForm.seoMetaDescription,
    });
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to update video details.');
      return;
    }
    onFeedback('success', 'Video metadata, tags, and SEO fields updated.');
    setEditModalVideo(null);
    setEditForm(null);
    loadData();
  };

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

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCategoryName.trim()) return;
    setBusyId('new-cat');
    const res = await adminControlService.createVideoCategory({
      name: newCategoryName.trim(),
      slug: newCategorySlug.trim() || undefined,
      description: newCategoryDesc.trim(),
      sortOrder: Number(newCategorySort) || 50,
    });
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to create category.');
      return;
    }
    setNewCategoryName('');
    setNewCategorySlug('');
    setNewCategoryDesc('');
    onFeedback('success', 'Category created successfully.');
    loadData();
  };

  const handleToggleCategoryActive = async (cat: any) => {
    setBusyId(cat.slug);
    const res = await adminControlService.updateVideoCategory(cat.slug, {
      isActive: !cat.is_active,
    });
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to update category.');
      return;
    }
    onFeedback('success', `Category "${cat.name_en}" updated.`);
    loadData();
  };

  const handleDeleteCategory = async (slug: string) => {
    setBusyId(slug);
    const res = await adminControlService.deleteVideoCategory(slug, reassignTarget || 'entertainment');
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to delete category.');
      return;
    }
    onFeedback(
      'success',
      `Category "${slug}" deleted cleanly. Any linked videos were reassigned safely.`
    );
    loadData();
  };

  const handleCreateTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTagName.trim()) return;
    setBusyId('new-tag');
    const res = await adminControlService.createVideoTag({
      name: newTagName.trim(),
      slug: newTagSlug.trim() || undefined,
    });
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to create tag.');
      return;
    }
    setNewTagName('');
    setNewTagSlug('');
    onFeedback('success', 'Tag created successfully.');
    loadData();
  };

  const handleDeleteTag = async (slug: string) => {
    setBusyId(slug);
    const res = await adminControlService.deleteVideoTag(slug);
    setBusyId(null);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to delete tag.');
      return;
    }
    onFeedback('success', `Tag #${slug} deleted without affecting any videos.`);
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

  const handleSavePlatformSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    const res = await adminControlService.updateVideoPlatformSettings(platformSettings);
    setSavingSettings(false);
    if (res.unauthorized) return onUnauthorized();
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to save Player & Video SEO settings.');
      return;
    }
    if (res.data?.settings) setPlatformSettings(res.data.settings);
    onFeedback('success', 'Video Homepage SEO and Player controls saved.');
  };

  const tabs = [
    { id: 'pending_review', label: 'Pending Review' },
    { id: 'published', label: 'Published' },
    { id: 'rejected', label: 'Rejected' },
    { id: 'takedown', label: 'Takedown' },
    { id: 'all', label: 'All Videos' },
    { id: 'categories', label: 'Categories' },
    { id: 'tags', label: 'Tags' },
    { id: 'platform_settings', label: 'Player & Video SEO' },
    { id: 'reports', label: 'Video Reports' },
    { id: 'ad_settings', label: 'VAST Ad Settings' },
  ] as const;

  const isVideoQueueTab = ['all', 'pending_review', 'published', 'rejected', 'takedown'].includes(tab);

  return (
    <div className="space-y-6">
      {/* Status Banner if R2 missing */}
      {r2Configured === false && isVideoQueueTab && (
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
      ) : tab === 'platform_settings' ? (
        <form
          onSubmit={handleSavePlatformSettings}
          className="bg-[#0B1120] border border-slate-800 rounded-xl p-6 space-y-5 max-w-3xl"
        >
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-800">
            <Sliders className="w-5 h-5 text-violet-400" />
            <div>
              <h2 className="text-sm font-bold text-white">Video Homepage SEO & Player Controls</h2>
              <p className="text-xs text-slate-400">
                Manage Video Homepage SEO tags, Hero text, and default playback capabilities.
              </p>
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Video Homepage &lt;title&gt; &amp; Hero H1
              </label>
              <input
                type="text"
                maxLength={140}
                value={platformSettings.heroH1 || ''}
                onChange={(e) =>
                  setPlatformSettings({
                    ...platformSettings,
                    heroH1: e.target.value,
                    seoTitle: e.target.value,
                  })
                }
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Video Homepage SEO Title Override
              </label>
              <input
                type="text"
                maxLength={140}
                value={platformSettings.seoTitle || ''}
                onChange={(e) => setPlatformSettings({ ...platformSettings, seoTitle: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                Hero Description &amp; Meta Description
              </label>
              <textarea
                rows={2}
                maxLength={320}
                value={platformSettings.seoMetaDescription || ''}
                onChange={(e) =>
                  setPlatformSettings({
                    ...platformSettings,
                    seoMetaDescription: e.target.value,
                    heroDescription: e.target.value,
                  })
                }
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">Hero CTA Label</label>
              <input
                type="text"
                maxLength={60}
                value={platformSettings.heroCtaLabel || ''}
                onChange={(e) => setPlatformSettings({ ...platformSettings, heroCtaLabel: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>
          </div>

          <div className="pt-2 border-t border-slate-800 space-y-2">
            <h3 className="text-xs font-bold text-white uppercase tracking-wider">Player Capabilities</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                { key: 'playbackSpeedEnabled', label: 'Enable Playback Speed Selector (0.5x–2x)' },
                { key: 'pipEnabled', label: 'Enable Picture-in-Picture (PiP) when supported' },
                { key: 'keyboardShortcutsEnabled', label: 'Enable Keyboard Shortcuts (Space, Left/Right)' },
                { key: 'doubleTapSeekEnabled', label: 'Enable Mobile Double-Tap ±10s Seek' },
                { key: 'autoPlayNext', label: 'Enable Auto-Play Next Related Video' },
              ].map((opt) => (
                <label
                  key={opt.key}
                  className="flex items-center justify-between gap-2 p-3 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer"
                >
                  <span>{opt.label}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(platformSettings[opt.key])}
                    onChange={(e) =>
                      setPlatformSettings({ ...platformSettings, [opt.key]: e.target.checked })
                    }
                    className="w-4 h-4 accent-violet-500"
                  />
                </label>
              ))}
            </div>
          </div>

          <div className="pt-2">
            <button
              type="submit"
              disabled={savingSettings}
              className="px-5 py-2.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {savingSettings ? 'Saving...' : 'Save Player & Video SEO Settings'}
            </button>
          </div>
        </form>
      ) : tab === 'categories' ? (
        <div className="space-y-6 max-w-4xl">
          <form
            onSubmit={handleCreateCategory}
            className="bg-[#0B1120] border border-slate-800 rounded-xl p-5 space-y-4"
          >
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <FolderOpen className="w-4 h-4 text-violet-400" />
              <span>Create Video Category</span>
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <input
                type="text"
                required
                placeholder="Category Name (e.g. Desi HD)"
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                className="px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
              <input
                type="text"
                placeholder="Slug (auto if blank)"
                value={newCategorySlug}
                onChange={(e) => setNewCategorySlug(e.target.value)}
                className="px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white font-mono"
              />
              <input
                type="text"
                placeholder="Short Description"
                value={newCategoryDesc}
                onChange={(e) => setNewCategoryDesc(e.target.value)}
                className="px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
              <div className="flex gap-2">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={newCategorySort}
                  onChange={(e) => setNewCategorySort(Number(e.target.value))}
                  title="Sort Order"
                  className="w-20 px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                />
                <button
                  type="submit"
                  disabled={busyId === 'new-cat'}
                  className="flex-1 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </div>
            </div>
          </form>

          <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <div className="text-xs text-slate-400">
                Deleting a category safely reassigns linked videos and never deletes any video records.
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-400">Reassign deleted to:</span>
                <select
                  value={reassignTarget}
                  onChange={(e) => setReassignTarget(e.target.value)}
                  className="px-2.5 py-1 rounded bg-[#0D1526] border border-slate-700 text-xs text-white"
                >
                  {categories.map((c) => (
                    <option key={c.slug} value={c.slug}>
                      {c.name_en} ({c.slug})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {categories.map((cat) => (
              <div
                key={cat.slug}
                className="p-3 rounded-lg bg-[#0D1526] border border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div>
                  <div className="font-bold text-white flex items-center gap-2">
                    <span>{cat.name_en}</span>
                    <span className="font-mono text-[11px] text-violet-300">{cat.slug}</span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-mono ${
                        cat.is_active ? 'bg-emerald-950 text-emerald-300' : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {cat.is_active ? 'active' : 'hidden'}
                    </span>
                  </div>
                  {cat.description_en && <div className="text-slate-400 mt-0.5">{cat.description_en}</div>}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyId === cat.slug}
                    onClick={() => handleToggleCategoryActive(cat)}
                    className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  >
                    {cat.is_active ? 'Hide' : 'Enable'}
                  </button>
                  {cat.slug !== 'entertainment' && (
                    <button
                      type="button"
                      disabled={busyId === cat.slug}
                      onClick={() => handleDeleteCategory(cat.slug)}
                      className="px-3 py-1.5 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-800 text-rose-200 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : tab === 'tags' ? (
        <div className="space-y-6 max-w-3xl">
          <form
            onSubmit={handleCreateTag}
            className="bg-[#0B1120] border border-slate-800 rounded-xl p-5 space-y-4"
          >
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <TagIcon className="w-4 h-4 text-violet-400" />
              <span>Create Video Tag</span>
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                required
                placeholder="Tag Display Name (e.g. Amateur)"
                value={newTagName}
                onChange={(e) => setNewTagName(e.target.value)}
                className="px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
              <input
                type="text"
                placeholder="Tag Slug (optional, e.g. amateur)"
                value={newTagSlug}
                onChange={(e) => setNewTagSlug(e.target.value)}
                className="px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white font-mono"
              />
              <button
                type="submit"
                disabled={busyId === 'new-tag'}
                className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Tag</span>
              </button>
            </div>
          </form>

          <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-5 space-y-3">
            {tags.length === 0 ? (
              <div className="text-xs text-slate-400 text-center py-6">No custom tags added yet.</div>
            ) : (
              <div className="flex flex-wrap gap-2.5">
                {tags.map((t) => (
                  <div
                    key={t.slug}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-white"
                  >
                    <span className="font-mono text-violet-300">#{t.slug}</span>
                    <span className="text-slate-400">({t.name})</span>
                    <button
                      type="button"
                      disabled={busyId === t.slug}
                      onClick={() => handleDeleteTag(t.slug)}
                      title="Delete tag without deleting videos"
                      className="text-rose-400 hover:text-rose-300 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : tab === 'ad_settings' ? (
        <form
          onSubmit={handleSaveAdSettings}
          className="bg-[#0B1120] border border-slate-800 rounded-xl p-6 space-y-5 max-w-3xl"
        >
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-800">
            <Settings className="w-5 h-5 text-violet-400" />
            <div>
              <h2 className="text-sm font-bold text-white">In-Stream VAST &amp; Video Upload Configuration</h2>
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
                    {v.isShort && (
                      <span className="px-2 py-0.5 rounded bg-pink-950/70 text-pink-300 border border-pink-800/60 text-[10px] font-mono">
                        SHORT
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400">
                    Creator: <span className="text-slate-200">{v.uploaderNickname}</span> · Category:{' '}
                    <span className="text-slate-200">{v.categorySlug}</span> · Views: {v.viewCount}
                  </div>
                  {Array.isArray(v.tags) && v.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {v.tags.map((tg: string) => (
                        <span key={tg} className="text-[10px] text-violet-300 font-mono">
                          #{tg}
                        </span>
                      ))}
                    </div>
                  )}
                  {v.moderationReason && (
                    <div className="text-xs text-rose-300">Note: {v.moderationReason}</div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => openEditModal(v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5 text-violet-400" />
                  <span>Edit</span>
                </button>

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
                    <span>Approve &amp; Publish</span>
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

      {/* Edit Video Modal */}
      {editModalVideo && editForm && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveEditVideo}
            className="bg-[#0B1120] border border-slate-800 rounded-2xl max-w-2xl w-full p-6 space-y-4 my-8"
          >
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <h3 className="text-base font-bold text-white">Edit Video &amp; SEO Metadata</h3>
              <button
                type="button"
                onClick={() => {
                  setEditModalVideo(null);
                  setEditForm(null);
                }}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Title</label>
                <input
                  type="text"
                  required
                  minLength={3}
                  maxLength={128}
                  value={editForm.title}
                  onChange={(e) => setEditForm({ ...editForm, title: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Category</label>
                <select
                  value={editForm.categorySlug}
                  onChange={(e) => setEditForm({ ...editForm, categorySlug: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                >
                  {(categories.length > 0
                    ? categories
                    : [{ slug: editForm.categorySlug, name_en: editForm.categorySlug }]
                  ).map((c) => (
                    <option key={c.slug} value={c.slug}>
                      {c.name_en} ({c.slug})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1">Description</label>
              <textarea
                rows={3}
                value={editForm.description}
                onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Status</label>
                <select
                  value={editForm.status}
                  onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                >
                  <option value="pending_review">Pending Review</option>
                  <option value="published">Published</option>
                  <option value="rejected">Rejected</option>
                  <option value="takedown">Takedown</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Visibility</label>
                <select
                  value={editForm.visibility}
                  onChange={(e) => setEditForm({ ...editForm, visibility: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                >
                  <option value="public">Public</option>
                  <option value="unlisted">Unlisted</option>
                </select>
              </div>
            </div>

            {/* Tag chips editor */}
            <div className="space-y-2">
              <label className="block text-xs font-semibold text-slate-300">Tags</label>
              <div className="flex flex-wrap gap-1.5">
                {editForm.tags.map((tg) => (
                  <span
                    key={tg}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-violet-600/25 border border-violet-500/40 text-xs text-violet-200"
                  >
                    <span>#{tg}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEditForm({ ...editForm, tags: editForm.tags.filter((x) => x !== tg) })
                      }
                      className="hover:text-white cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Add tag slug..."
                  value={editForm.newTagInput}
                  onChange={(e) => setEditForm({ ...editForm, newTagInput: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      const clean = normalizeTagSlugAdmin(editForm.newTagInput);
                      if (clean && !editForm.tags.includes(clean)) {
                        setEditForm({ ...editForm, tags: [...editForm.tags, clean], newTagInput: '' });
                      }
                    }
                  }}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                />
                <button
                  type="button"
                  onClick={() => {
                    const clean = normalizeTagSlugAdmin(editForm.newTagInput);
                    if (clean && !editForm.tags.includes(clean)) {
                      setEditForm({ ...editForm, tags: [...editForm.tags, clean], newTagInput: '' });
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-white cursor-pointer"
                >
                  Add Tag
                </button>
              </div>
              {tags.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {tags.slice(0, 10).map((t) => (
                    <button
                      key={t.slug}
                      type="button"
                      onClick={() => {
                        if (!editForm.tags.includes(t.slug)) {
                          setEditForm({ ...editForm, tags: [...editForm.tags, t.slug] });
                        }
                      }}
                      className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] text-slate-300 hover:border-violet-400 cursor-pointer"
                    >
                      +#{t.slug}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="flex items-center gap-2 p-2.5 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editForm.isFeatured}
                  onChange={(e) => setEditForm({ ...editForm, isFeatured: e.target.checked })}
                />
                <span>Featured</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editForm.isTrending}
                  onChange={(e) => setEditForm({ ...editForm, isTrending: e.target.checked })}
                />
                <span>Trending</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg bg-[#0D1526] border border-slate-800 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editForm.isShort}
                  onChange={(e) => setEditForm({ ...editForm, isShort: e.target.checked })}
                />
                <span>Short Clip</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-800">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">SEO Title (optional)</label>
                <input
                  type="text"
                  maxLength={140}
                  value={editForm.seoTitle}
                  onChange={(e) => setEditForm({ ...editForm, seoTitle: e.target.value })}
                  placeholder="Defaults to Video Title"
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  SEO Meta Description (optional)
                </label>
                <input
                  type="text"
                  maxLength={320}
                  value={editForm.seoMetaDescription}
                  onChange={(e) => setEditForm({ ...editForm, seoMetaDescription: e.target.value })}
                  placeholder="Defaults to Video Description"
                  className="w-full px-3 py-2 rounded-lg bg-[#0D1526] border border-slate-700 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setEditModalVideo(null);
                  setEditForm(null);
                }}
                className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyId === editModalVideo.id}
                className="px-5 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold cursor-pointer"
              >
                {busyId === editModalVideo.id ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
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
