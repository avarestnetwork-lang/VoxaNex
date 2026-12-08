import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth, GUEST_AVATARS } from '../context/AuthContext';
import { safetyService } from '../services/safetyService';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { BlockedUserEntry, CallerTuneId, RingtoneId, UserConnection } from '../types';
import {
  CALLER_TUNE_OPTIONS,
  RINGTONE_OPTIONS,
  getSharedCallAudioController,
  normalizeCallerTune,
  normalizeRingtone,
} from '../lib/callAudio';
import {
  User,
  Settings,
  ShieldCheck,
  ShieldAlert,
  Bell,
  Sliders,
  Save,
  CheckCircle,
  Clock,
  Sparkles,
  UserX,
  Users,
  Download,
  Trash2,
  Eye,
  EyeOff,
  Tag,
  AlertCircle,
  Lock,
  Upload,
  Music,
  Play,
  Square,
  Volume2,
} from 'lucide-react';
import { AvatarView } from '../components/common/AvatarView';

const INTERESTS_OPTIONS = [
  'Tech & AI',
  'Cricket & Football',
  'Music & Bands',
  'Bengali Literature',
  'Movies & Shows',
  'Travel & Food',
  'Gaming & Esports',
  'Freelance & Remote',
  'Photography',
  'Startups',
];

export const ProfileSettingsPage: React.FC = () => {
  const { navigate } = useRouter();
  const { language, setLanguage, t } = useLanguage();
  const { user, is18Verified, ageDeclarationAccepted, setAvatar, uploadAvatar, updatePreferences, logout, deleteAccount } = useAuth();
  const isTrusted18Verified = Boolean(is18Verified || user?.is18Verified);
  const hasAdultDeclaration = Boolean(
    isTrusted18Verified || ageDeclarationAccepted || user?.ageDeclarationAccepted
  );

  const [activeTab, setActiveTab] = useState<'profile' | 'privacy' | 'blocked' | 'connections'>('profile');

  // Form states
  const [nicknameInput, setNicknameInput] = useState(user.nickname);
  const [bioInput, setBioInput] = useState(user.bio || '');
  const [selectedInterests, setSelectedInterests] = useState<string[]>(user.interests || ['Tech & AI', 'Music & Bands']);
  const [onlineVisibility, setOnlineVisibility] = useState<'online' | 'away' | 'stealth_invisible'>(user.onlineVisibility || 'online');
  const [allowDiscoverability, setAllowDiscoverability] = useState<boolean>(user.allowDiscoverability !== false);
  const [dmPolicy, setDmPolicy] = useState<'everyone' | 'connections_only' | 'nobody'>(user.allowDirectMessages || 'everyone');
  const [safeFilter, setSafeFilter] = useState(user.safeFilterEnabled);
  const [sounds, setSounds] = useState(user.notificationSounds);
  const [audioCallEnabled, setAudioCallEnabled] = useState<boolean>(user.audioCallEnabled !== false);
  const [videoCallEnabled, setVideoCallEnabled] = useState<boolean>(user.videoCallEnabled !== false);
  const [callerTune, setCallerTune] = useState<CallerTuneId>(() => normalizeCallerTune(user.callerTune, 'default'));
  const [ringtone, setRingtone] = useState<RingtoneId>(() => normalizeRingtone(user.ringtone, 'default'));
  const [previewingKind, setPreviewingKind] = useState<'caller_tune' | 'ringtone' | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Dirty-tracking to sync async session restoration without overwriting unsaved edits
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const lastSyncedUserIdRef = useRef<string>(user.id);
  const saveSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);

  // Status feedback
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Blocked users & connections
  const [blockedUsers, setBlockedUsers] = useState<BlockedUserEntry[]>([]);
  const [connections, setConnections] = useState<UserConnection[]>([]);
  const [newBlockUsername, setNewBlockUsername] = useState('');
  const [blockActionMsg, setBlockActionMsg] = useState<string | null>(null);

  // Modals
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);

  const stopAudioPreview = () => {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    const controller = getSharedCallAudioController();
    const snap = controller.getState();
    if (snap.mode === 'preview_caller_tune' || snap.mode === 'preview_ringtone') {
      controller.stopAll();
    }
    setPreviewingKind(null);
  };

  const handleTogglePreview = (kind: 'caller_tune' | 'ringtone', tuneId: CallerTuneId | RingtoneId) => {
    if (previewingKind === kind || tuneId === 'off') {
      stopAudioPreview();
      return;
    }
    stopAudioPreview();
    getSharedCallAudioController().startPreview(kind, tuneId, 4200);
    setPreviewingKind(kind);
    previewTimerRef.current = setTimeout(() => {
      setPreviewingKind(null);
      previewTimerRef.current = null;
    }, 4300);
  };

  useEffect(() => {
    if (activeTab !== 'privacy') {
      stopAudioPreview();
    }
  }, [activeTab]);

  useEffect(() => {
    return () => {
      if (saveSuccessTimerRef.current) {
        clearTimeout(saveSuccessTimerRef.current);
      }
      stopAudioPreview();
    };
  }, []);

  useEffect(() => {
    const userChanged = lastSyncedUserIdRef.current !== user.id;
    if (userChanged) {
      lastSyncedUserIdRef.current = user.id;
      setHasUnsavedChanges(false);
    }

    if (userChanged || !hasUnsavedChanges) {
      setNicknameInput(user.nickname);
      setBioInput(user.bio || '');
      if (user.interests && user.interests.length > 0) {
        setSelectedInterests(user.interests);
      }
      setOnlineVisibility(user.onlineVisibility || 'online');
      setAllowDiscoverability(user.allowDiscoverability !== false);
      setDmPolicy(user.allowDirectMessages || 'everyone');
      setSafeFilter(user.safeFilterEnabled);
      setSounds(user.notificationSounds);
      setAudioCallEnabled(user.audioCallEnabled !== false);
      setVideoCallEnabled(user.videoCallEnabled !== false);
      setCallerTune(normalizeCallerTune(user.callerTune, 'default'));
      setRingtone(normalizeRingtone(user.ringtone, 'default'));
    }
  }, [user, hasUnsavedChanges]);

  useEffect(() => {
    async function loadBlockedAndConnections() {
      if (!user.id) return;
      const blocks = await safetyService.getBlockedUsers(user.id);
      setBlockedUsers(blocks);

      const conns = await safetyService.getConnections(user.id);
      setConnections(conns);
    }
    loadBlockedAndConnections();
  }, [user.id]);

  const toggleInterest = (interest: string) => {
    if (selectedInterests.includes(interest)) {
      setSelectedInterests(selectedInterests.filter((i) => i !== interest));
      setHasUnsavedChanges(true);
    } else {
      if (selectedInterests.length >= 6) return;
      setSelectedInterests([...selectedInterests, interest]);
      setHasUnsavedChanges(true);
    }
  };

  const validateNickname = (name: string): boolean => {
    const trimmed = name.trim();
    if (trimmed.length < 3 || trimmed.length > 24) {
      setValidationError('Nickname must be between 3 and 24 characters.');
      return false;
    }
    const validChars = /^[a-zA-Z0-9_]+$/;
    if (!validChars.test(trimmed)) {
      setValidationError('Nickname may only contain letters, numbers, and underscores (no spaces).');
      return false;
    }
    setValidationError(null);
    return true;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!validateNickname(nicknameInput)) {
      return;
    }

    setSaving(true);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      // Submit nickname and bio together in a single authenticated profile update request
      const prefRes = await updatePreferences({
        nickname: nicknameInput.trim(),
        bio: bioInput.trim(),
        interests: selectedInterests,
        onlineVisibility,
        allowDiscoverability,
        allowDirectMessages: dmPolicy,
        safeFilterEnabled: safeFilter,
        notificationSounds: sounds,
        audioCallEnabled,
        videoCallEnabled,
        callerTune,
        ringtone,
      });

      if (!prefRes.success) {
        setValidationError(prefRes.error || 'Failed to update profile preferences.');
        return;
      }

      setHasUnsavedChanges(false);
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      setValidationError('Unexpected error while saving profile changes. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarChange = async (av: string) => {
    if (saving) return;
    setSaving(true);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      const res = await setAvatar(av);
      if (!res.success) {
        setValidationError(res.error || 'Failed to update avatar.');
        return;
      }
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      setValidationError('Unexpected error while updating avatar. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleCustomAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setValidationError('File exceeds 5 MB size limit. Please choose a smaller image.');
      return;
    }

    setUploadingAvatar(true);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      const res = await uploadAvatar(file);
      if (!res.success) {
        setValidationError(res.error || 'Failed to upload profile picture.');
        return;
      }
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      setValidationError('Unexpected error uploading profile picture. Please try again.');
    } finally {
      setUploadingAvatar(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleUnblock = async (targetId: string) => {
    await safetyService.toggleBlockUser({
      blockerId: user.id,
      targetId,
      blocked: false,
    });
    setBlockedUsers(blockedUsers.filter((b) => b.targetId !== targetId));
    setBlockActionMsg('User unblocked successfully.');
    setTimeout(() => setBlockActionMsg(null), 2000);
  };

  const handleAddBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBlockUsername.trim()) return;

    await safetyService.toggleBlockUser({
      blockerId: user.id,
      targetId: newBlockUsername.trim().toLowerCase(),
      targetNickname: newBlockUsername.trim(),
      blocked: true,
      reason: 'Manual user block via settings',
    });

    setBlockedUsers([
      ...blockedUsers,
      {
        targetId: newBlockUsername.trim().toLowerCase(),
        targetNickname: newBlockUsername.trim(),
        targetAvatar: '👤',
        blockedAt: new Date().toISOString(),
      },
    ]);
    setNewBlockUsername('');
    setBlockActionMsg('User added to block list.');
    setTimeout(() => setBlockActionMsg(null), 2000);
  };

  const handleExportData = async () => {
    setExporting(true);
    const data = await safetyService.exportUserData(user.id);
    setExporting(false);

    if (data) {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `chatlustora_privacy_export_${user.nickname.toLowerCase()}_${Date.now()}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setValidationError(null);
    try {
      const res = await deleteAccount();
      if (res.success) {
        setDeleteModalOpen(false);
        navigate('/');
      } else {
        setValidationError(res.message || 'Failed to complete account deletion.');
      }
    } catch (err: any) {
      setValidationError(err?.message || 'Unexpected error during account deletion.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8 space-y-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-cyan-400 tracking-wider uppercase mb-1">
            <Settings className="w-4 h-4" />
            <span>Profile & Privacy Governance</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">
            {language === 'bn' ? 'ব্যবহারকারী প্রোফাইল ও সেটিংস' : 'Profile, Privacy & Safety Settings'}
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-0.5">
            {language === 'bn'
              ? 'আপনার ছদ্মনাম, উপস্থিতি, ব্লক তালিকা ও গোপনীয়তা নিয়ন্ত্রণ করুন।'
              : 'Configure your pseudonym, interests, presence visibility, blocked list, and personal data.'}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <Button variant="outline" size="sm" onClick={handleExportData} disabled={exporting}>
            <Download className="w-4 h-4 mr-1.5 text-cyan-400" />
            <span>{exporting ? 'Exporting...' : 'Export Data (JSON)'}</span>
          </Button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex rounded-xl bg-[#0c1222] p-1 border border-slate-800 gap-1 overflow-x-auto">
        {[
          { id: 'profile', label: 'Identity & Interests', icon: User },
          { id: 'privacy', label: 'Privacy & Visibility', icon: Eye },
          { id: 'blocked', label: `Blocked Users (${blockedUsers.length})`, icon: UserX },
          { id: 'connections', label: `Connections (${connections.length})`, icon: Users },
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-violet-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800/50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {saveSuccess && (
        <div className="p-3.5 rounded-xl bg-emerald-950/30 border border-emerald-800/60 text-xs text-emerald-300 flex items-center gap-2 animate-in fade-in">
          <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{language === 'bn' ? 'সেটিংস সফলভাবে সংরক্ষিত হয়েছে!' : 'Settings updated successfully!'}</span>
        </div>
      )}

      {validationError && (
        <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-800/60 text-xs text-rose-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{validationError}</span>
        </div>
      )}

      {/* TAB 1: Profile & Interests */}
      {activeTab === 'profile' && (
        <form onSubmit={handleSave} className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {/* Identity Badge */}
          <div className="p-6 rounded-2xl border border-slate-800 bg-[#0d1322] space-y-6">
            <div className="text-center space-y-3">
              <div className="w-20 h-20 rounded-2xl bg-gradient-to-tr from-violet-600 to-indigo-600 p-1 mx-auto shadow-xl">
                <div className="w-full h-full bg-[#0a0f1d] rounded-[14px] overflow-hidden flex items-center justify-center text-3xl select-none">
                  <AvatarView avatar={user.avatar} nickname={user.nickname} className="w-full h-full text-2xl" />
                </div>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">{user.nickname}</h2>
                <div className="text-xs text-slate-400 font-mono mt-0.5">
                  {user.isGuest ? 'Temporary Guest Handle' : 'Registered Member'}
                </div>
              </div>
            </div>

            {/* Custom Picture Upload */}
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".jpg,.jpeg,.png,.webp,.gif,image/jpeg,image/png,image/webp,image/gif"
                onChange={handleCustomAvatarUpload}
                className="hidden"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full flex items-center justify-center gap-1.5"
                disabled={uploadingAvatar || saving}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="w-4 h-4 text-cyan-400" />
                <span>{uploadingAvatar ? 'Uploading Picture...' : 'Upload Profile Picture'}</span>
              </Button>
              <span className="text-[10px] text-slate-500 text-center block mt-1">
                JPG, PNG, WebP, GIF (max 5 MB)
              </span>
            </div>

            {/* Change Emoji Avatar */}
            <div>
              <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2 text-center">
                Or Choose Emoji Avatar
              </label>
              <div className="grid grid-cols-4 gap-2">
                {GUEST_AVATARS.map((av) => (
                  <button
                    key={av}
                    type="button"
                    disabled={saving || uploadingAvatar}
                    onClick={() => handleAvatarChange(av)}
                    className={`h-9 rounded-lg flex items-center justify-center text-base border transition-all disabled:opacity-50 ${
                      user.avatar === av
                        ? 'border-cyan-400 bg-cyan-950/40 text-cyan-300'
                        : 'border-slate-800 bg-[#101729] hover:bg-slate-800'
                    }`}
                  >
                    {av}
                  </button>
                ))}
              </div>
            </div>

            {/* 18+ Status in Profile */}
            <div className="pt-3 border-t border-slate-800/80 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-300">Adult (18+) Access:</span>
                {isTrusted18Verified ? (
                  <span className="text-emerald-400 flex items-center gap-1 font-mono">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Verified</span>
                  </span>
                ) : hasAdultDeclaration ? (
                  <span className="text-cyan-400 flex items-center gap-1 font-mono">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>18+ Confirmed</span>
                  </span>
                ) : (
                  <span className="text-slate-400 flex items-center gap-1 font-mono">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    <span>Not Confirmed</span>
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => navigate('/age-gate')}
                className="text-[11px] text-cyan-400 hover:underline block text-left"
              >
                {hasAdultDeclaration ? 'Review or Revoke 18+ Declaration' : 'Confirm 18+ Access'}
              </button>
            </div>
          </div>

          {/* Form Fields */}
          <div className="md:col-span-2 space-y-6">
            <div className="p-6 rounded-2xl border border-slate-800 bg-[#0d1322] space-y-5">
              <h3 className="text-sm font-bold text-white tracking-tight pb-3 border-b border-slate-800 flex items-center gap-2">
                <User className="w-4 h-4 text-violet-400" />
                <span>Pseudonym & Bio</span>
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                    Unique Username
                  </label>
                  <input
                    type="text"
                    value={nicknameInput}
                    onChange={(e) => {
                      setNicknameInput(e.target.value);
                      setHasUnsavedChanges(true);
                      validateNickname(e.target.value);
                    }}
                    maxLength={24}
                    placeholder="letters_numbers_only"
                    className="w-full bg-[#101729] border border-slate-800 rounded-lg px-3.5 py-2 text-xs text-white focus:outline-none focus:border-cyan-500 font-mono"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">3-24 characters, alphanumeric and underscores</span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                    Interface Language
                  </label>
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value as any)}
                    className="w-full bg-[#101729] border border-slate-800 rounded-lg px-3.5 py-2 text-xs text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="en">English (Global)</option>
                    <option value="bn">বাংলা (Bengali)</option>
                  </select>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
                    Bio / Status (Optional)
                  </label>
                  <span className="text-[10px] text-slate-500">{bioInput.length}/250</span>
                </div>
                <textarea
                  rows={2}
                  maxLength={250}
                  value={bioInput}
                  onChange={(e) => {
                    setBioInput(e.target.value);
                    setHasUnsavedChanges(true);
                  }}
                  placeholder="e.g. Dhaka explorer · Music listener & tech enthusiast"
                  className="w-full bg-[#101729] border border-slate-800 rounded-lg p-3 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              {/* Optional Interests Chips */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                  Optional Interests (Select up to 6 for partner matching)
                </label>
                <div className="flex flex-wrap gap-2">
                  {INTERESTS_OPTIONS.map((item) => {
                    const isSelected = selectedInterests.includes(item);
                    return (
                      <button
                        key={item}
                        type="button"
                        onClick={() => toggleInterest(item)}
                        className={`text-xs px-3 py-1.5 rounded-lg border transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-violet-600/30 border-violet-500 text-violet-200'
                            : 'bg-[#101729] border-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        {item}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="pt-3 border-t border-slate-800 flex justify-end">
                <Button type="submit" variant="primary" size="md" disabled={saving}>
                  <Save className="w-4 h-4 mr-1.5" />
                  <span>{saving ? (language === 'bn' ? 'সংরক্ষণ হচ্ছে...' : 'Saving...') : 'Save Profile Changes'}</span>
                </Button>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* TAB 2: Privacy & Visibility Controls */}
      {activeTab === 'privacy' && (
        <form onSubmit={handleSave} className="max-w-3xl space-y-6">
          <div className="p-6 rounded-2xl border border-slate-800 bg-[#0d1322] space-y-5">
            <h3 className="text-sm font-bold text-white tracking-tight pb-3 border-b border-slate-800 flex items-center gap-2">
              <Eye className="w-4 h-4 text-cyan-400" />
              <span>Presence & Discoverability</span>
            </h3>

            <div className="space-y-4">
              {/* Online Visibility Mode */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                  Online Status Visibility
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {[
                    { id: 'online', label: 'Visible (Online)', desc: 'Broadcasts active status to room members.' },
                    { id: 'away', label: 'Away / Idle', desc: 'Shows as idle in participant lists.' },
                    { id: 'stealth_invisible', label: 'Stealth / Invisible', desc: 'Hides presence completely while browsing.' },
                  ].map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => {
                        setOnlineVisibility(mode.id as any);
                        setHasUnsavedChanges(true);
                      }}
                      className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                        onlineVisibility === mode.id
                          ? 'border-cyan-500 bg-cyan-950/30 text-white'
                          : 'border-slate-800 bg-[#101729] text-slate-400 hover:text-white'
                      }`}
                    >
                      <div className="text-xs font-bold text-white mb-1">{mode.label}</div>
                      <div className="text-[11px] text-slate-400 leading-tight">{mode.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Direct Messages Policy */}
              <div className="pt-3 border-t border-slate-800">
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                  Who Can Send You Direct Messages
                </label>
                <select
                  value={dmPolicy}
                  onChange={(e) => {
                    setDmPolicy(e.target.value as any);
                    setHasUnsavedChanges(true);
                  }}
                  className="w-full bg-[#101729] border border-slate-800 rounded-lg px-3.5 py-2 text-xs text-white focus:outline-none focus:border-cyan-500"
                >
                  <option value="everyone">Everyone (Open communication)</option>
                  <option value="connections_only">Connections / Friends Only</option>
                  <option value="nobody">Nobody (Private mode)</option>
                </select>
              </div>

              {/* Matching Discoverability Toggle */}
              <div className="pt-3 border-t border-slate-800">
                <label className="flex items-center justify-between cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-white">Random Matching Discoverability</div>
                    <div className="text-[11px] text-slate-400">
                      Allow other users in matching queue to find and connect with you
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={allowDiscoverability}
                    onChange={(e) => {
                      setAllowDiscoverability(e.target.checked);
                      setHasUnsavedChanges(true);
                    }}
                    className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500"
                  />
                </label>
              </div>

              {/* Content Safety Filter */}
              <div className="pt-3 border-t border-slate-800">
                <label className="flex items-center justify-between cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-white">Automated Hate Speech & Abuse Filter</div>
                    <div className="text-[11px] text-slate-400">
                      Masks known insults, threats, and spam links before display
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={safeFilter}
                    onChange={(e) => {
                      setSafeFilter(e.target.checked);
                      setHasUnsavedChanges(true);
                    }}
                    className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500"
                  />
                </label>
              </div>

              {/* Calling Preferences Section */}
              <div className="pt-3 border-t border-slate-800 space-y-3">
                <h4 className="text-xs font-bold text-white uppercase tracking-wider">Calling Preferences</h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="p-3 rounded-xl border border-slate-800 bg-[#101729] flex items-center justify-between cursor-pointer">
                    <div>
                      <div className="text-xs font-bold text-white">Audio Calling</div>
                      <div className="text-[10px] text-slate-400">Allow incoming & outgoing voice calls</div>
                    </div>
                    <input
                      type="checkbox"
                      checked={audioCallEnabled}
                      onChange={(e) => {
                        setAudioCallEnabled(e.target.checked);
                        setHasUnsavedChanges(true);
                      }}
                      className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500"
                    />
                  </label>

                  <label className="p-3 rounded-xl border border-slate-800 bg-[#101729] flex items-center justify-between cursor-pointer">
                    <div>
                      <div className="text-xs font-bold text-white">Video Calling</div>
                      <div className="text-[10px] text-slate-400">
                        {user.isGuest ? 'Member-only feature (locked)' : 'Allow incoming & outgoing video calls'}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      disabled={user.isGuest}
                      checked={!user.isGuest && videoCallEnabled}
                      onChange={(e) => {
                        if (!user.isGuest) {
                          setVideoCallEnabled(e.target.checked);
                          setHasUnsavedChanges(true);
                        }
                      }}
                      className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500 disabled:opacity-50"
                    />
                  </label>
                </div>

                {/* Caller Tune & Ringtone Audio Personalization */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                  <div className="p-3 rounded-xl border border-slate-800 bg-[#101729] space-y-2">
                    <div className="text-xs font-bold text-white flex items-center gap-1.5">
                      <Music className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                      <span>{language === 'bn' ? 'আউটগোয়িং কলার টিউন' : 'Outgoing Caller Tune'}</span>
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {language === 'bn'
                        ? 'আপনার আউটগোয়িং কল রিং হওয়ার সময় বাজে।'
                        : 'Plays for you while outgoing calls ring.'}
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        aria-label={language === 'bn' ? 'আউটগোয়িং কলার টিউন' : 'Outgoing Caller Tune'}
                        value={callerTune}
                        onChange={(e) => {
                          setCallerTune(normalizeCallerTune(e.target.value, 'default'));
                          setHasUnsavedChanges(true);
                          if (previewingKind === 'caller_tune') stopAudioPreview();
                        }}
                        className="flex-1 min-w-0 bg-[#0d1322] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500"
                      >
                        {CALLER_TUNE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label[language === 'bn' ? 'bn' : 'en']}
                          </option>
                        ))}
                      </select>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={callerTune === 'off' && previewingKind !== 'caller_tune'}
                        onClick={() => handleTogglePreview('caller_tune', callerTune)}
                        className="shrink-0"
                      >
                        {previewingKind === 'caller_tune' ? (
                          <>
                            <Square className="w-3 h-3 mr-1 fill-current" />
                            <span>{language === 'bn' ? 'থামান' : 'Stop'}</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3 mr-1" />
                            <span>{language === 'bn' ? 'শুনুন' : 'Preview'}</span>
                          </>
                        )}
                      </Button>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl border border-slate-800 bg-[#101729] space-y-2">
                    <div className="text-xs font-bold text-white flex items-center gap-1.5">
                      <Bell className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      <span>{language === 'bn' ? 'ইনকামিং রিংটোন' : 'Incoming Call Ringtone'}</span>
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {language === 'bn'
                        ? 'ইনকামিং কলের সময় বাজে (বন্ধ থাকলেও পপআপ আসবে)।'
                        : 'Plays when an incoming call arrives (independent of alerts).'}
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        aria-label={language === 'bn' ? 'ইনকামিং রিংটোন' : 'Incoming Call Ringtone'}
                        value={ringtone}
                        onChange={(e) => {
                          setRingtone(normalizeRingtone(e.target.value, 'default'));
                          setHasUnsavedChanges(true);
                          if (previewingKind === 'ringtone') stopAudioPreview();
                        }}
                        className="flex-1 min-w-0 bg-[#0d1322] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-cyan-500"
                      >
                        {RINGTONE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label[language === 'bn' ? 'bn' : 'en']}
                          </option>
                        ))}
                      </select>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={ringtone === 'off' && previewingKind !== 'ringtone'}
                        onClick={() => handleTogglePreview('ringtone', ringtone)}
                        className="shrink-0"
                      >
                        {previewingKind === 'ringtone' ? (
                          <>
                            <Square className="w-3 h-3 mr-1 fill-current" />
                            <span>{language === 'bn' ? 'থামান' : 'Stop'}</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="w-3 h-3 mr-1" />
                            <span>{language === 'bn' ? 'শুনুন' : 'Preview'}</span>
                          </>
                        )}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-slate-800 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setDeleteModalOpen(true)}
                className="text-xs text-rose-400 hover:text-rose-300 hover:underline cursor-pointer flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Account & Purge Data</span>
              </button>

              <Button type="submit" variant="primary" size="md" disabled={saving}>
                <Save className="w-4 h-4 mr-1.5" />
                <span>{saving ? (language === 'bn' ? 'সংরক্ষণ হচ্ছে...' : 'Saving...') : 'Save Privacy Settings'}</span>
              </Button>
            </div>
          </div>
        </form>
      )}

      {/* TAB 3: Blocked Users Manager */}
      {activeTab === 'blocked' && (
        <div className="max-w-3xl space-y-6">
          <div className="p-6 rounded-2xl border border-slate-800 bg-[#0d1322] space-y-5">
            <div>
              <h3 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
                <UserX className="w-4 h-4 text-rose-400" />
                <span>Blocked Accounts & Silenced Peers</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Blocked users cannot send you direct messages, match with you in roulette, or initiate WebRTC calls.
              </p>
            </div>

            {blockActionMsg && (
              <div className="p-3 rounded-lg bg-emerald-950/30 border border-emerald-800/60 text-xs text-emerald-300">
                {blockActionMsg}
              </div>
            )}

            {/* Manual block input */}
            <form onSubmit={handleAddBlock} className="flex gap-2">
              <input
                type="text"
                value={newBlockUsername}
                onChange={(e) => setNewBlockUsername(e.target.value)}
                placeholder="Enter username to block..."
                className="flex-1 bg-[#101729] border border-slate-800 rounded-lg px-3.5 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-rose-500"
              />
              <Button type="submit" variant="danger" size="sm">
                Block User
              </Button>
            </form>

            {/* List */}
            <div className="space-y-2 pt-2">
              {blockedUsers.length === 0 ? (
                <div className="p-8 text-center rounded-xl bg-[#090e18] border border-slate-800/80 text-xs text-slate-500">
                  No blocked users. You can block peers from chat, calls, or this manager.
                </div>
              ) : (
                blockedUsers.map((item) => (
                  <div
                    key={item.targetId}
                    className="p-3.5 rounded-xl border border-slate-800 bg-[#101729] flex items-center justify-between"
                  >
                    <div className="flex items-center gap-2.5">
                      <AvatarView avatar={item.targetAvatar} nickname={item.targetNickname} className="w-8 h-8 rounded-lg text-sm shrink-0" />
                      <div>
                        <div className="text-xs font-bold text-white">{item.targetNickname}</div>
                        <div className="text-[10px] text-slate-400 font-mono">
                          Blocked on {new Date(item.blockedAt).toLocaleDateString()}
                        </div>
                      </div>
                    </div>

                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleUnblock(item.targetId)}
                      className="text-slate-300 hover:text-white"
                    >
                      Unblock
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: Connections & Friends */}
      {activeTab === 'connections' && (
        <div className="max-w-3xl space-y-6">
          <div className="p-6 rounded-2xl border border-slate-800 bg-[#0d1322] space-y-5">
            <div>
              <h3 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
                <Users className="w-4 h-4 text-violet-400" />
                <span>Connected Friends</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Friends who you have connected with for direct calling and messaging privileges.
              </p>
            </div>

            <div className="space-y-2">
              {connections.filter((c) => c.status === 'accepted').length === 0 ? (
                <div className="p-8 text-center rounded-xl bg-[#090e18] border border-slate-800/80 text-xs text-slate-500">
                  No accepted friend connections yet. Connect with partners during random matches or direct chats!
                </div>
              ) : (
                connections
                  .filter((c) => c.status === 'accepted')
                  .map((c) => {
                  const partnerName = c.requesterId === user.id ? c.recipientNickname : c.requesterNickname;
                  const partnerAvatar = c.requesterId === user.id ? c.recipientAvatar : c.requesterAvatar;
                  return (
                    <div
                      key={c.id}
                      className="p-3.5 rounded-xl border border-slate-800 bg-[#101729] flex items-center justify-between"
                    >
                      <div className="flex items-center gap-2.5">
                        <AvatarView avatar={partnerAvatar} nickname={partnerName} className="w-8 h-8 rounded-lg text-sm shrink-0" />
                        <div>
                          <div className="text-xs font-bold text-white">{partnerName}</div>
                          <div className="text-[10px] text-emerald-400 font-mono">Connected Peer</div>
                        </div>
                      </div>

                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => navigate('/messages')}
                      >
                        Send Message
                      </Button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Account Deletion Modal */}
      {deleteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in">
          <div className="w-full max-w-md bg-[#0d1322] border border-rose-900/60 rounded-xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white flex items-center gap-2 text-rose-400">
              <Trash2 className="w-5 h-5" />
              <span>Confirm Permanent Account Deletion</span>
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              In compliance with data privacy standards, this action purges your profile, guest credentials, connection records, and moderation histories permanently.
            </p>
            <div className="p-3 rounded-lg bg-rose-950/30 border border-rose-900/50 text-[11px] text-rose-300">
              Notice: This action is immediate and non-reversible.
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" size="sm" onClick={() => setDeleteModalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={handleConfirmDelete}
                disabled={deleting}
              >
                {deleting ? 'Purging Data...' : 'Confirm Account Purge'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
