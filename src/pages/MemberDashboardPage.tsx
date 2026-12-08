import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth, GUEST_AVATARS } from '../context/AuthContext';
import { safetyService } from '../services/safetyService';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { SEOHead } from '../components/common/SEOHead';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { AvatarView } from '../components/common/AvatarView';
import { UserProfileModal, UserProfileModalMember } from '../components/chat/UserProfileModal';
import { resolveConnectionState } from '../utils/profilePrivacy';
import {
  CALLER_TUNE_OPTIONS,
  RINGTONE_OPTIONS,
  getSharedCallAudioController,
  normalizeCallerTune,
  normalizeRingtone,
} from '../lib/callAudio';
import { BlockedUserEntry, CallerTuneId, RingtoneId, UserConnection } from '../types';
import {
  User,
  Settings,
  Shield,
  ShieldCheck,
  ShieldAlert,
  Save,
  CheckCircle,
  UserX,
  Users,
  Download,
  Trash2,
  Eye,
  Tag,
  AlertCircle,
  Lock,
  MessageSquare,
  Compass,
  Heart,
  LogOut,
  ArrowRight,
  Upload,
  Camera,
  Video,
  Film,
  RefreshCw,
  Edit3,
  Image as ImageIcon,
  X,
  Check,
  Clock,
  UserCheck,
  UserMinus,
  Volume2,
  Play,
  Square,
  Music,
  Bell,
} from 'lucide-react';

const INTERESTS_OPTIONS = [
  'Bangla Chat',
  'Desi Dating',
  'Flirting & Romance',
  'Tech & Code',
  'Cricket & Sports',
  'Music & Bands',
  'Bengali Literature',
  'Movies & Shows',
  'Travel & Food',
  'Gaming & Esports',
  'Freelance & Remote',
  'Photography',
];

const ALLOWED_AVATAR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);
const ALLOWED_AVATAR_EXT_RE = /\.(jpe?g|png|webp|gif)$/i;
const MAX_AVATAR_FILE_BYTES = 5 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const MemberDashboardPage: React.FC = () => {
  const { navigate, params } = useRouter();
  const { language } = useLanguage();
  const {
    user,
    hasActiveSession,
    is18Verified,
    ageDeclarationAccepted,
    setAvatar,
    uploadAvatar,
    updatePreferences,
    logout,
    deleteAccount,
    hasPermission,
  } = useAuth();

  const resolveDashboardTab = (raw?: string): 'overview' | 'privacy' | 'blocked' | 'connections' | 'data' => {
    if (raw === 'privacy' || raw === 'blocked' || raw === 'connections' || raw === 'data' || raw === 'overview') {
      return raw;
    }
    return 'overview';
  };

  const [activeTab, setActiveTab] = useState<'overview' | 'privacy' | 'blocked' | 'connections' | 'data'>(() =>
    resolveDashboardTab(params?.tab)
  );

  useEffect(() => {
    if (params?.tab) {
      setActiveTab(resolveDashboardTab(params.tab));
    }
  }, [params?.tab]);

  // Identity Form State
  const [nicknameInput, setNicknameInput] = useState(user.nickname);
  const [bioInput, setBioInput] = useState(user.bio || '');
  const [selectedInterests, setSelectedInterests] = useState<string[]>(
    user.interests && user.interests.length > 0 ? user.interests : ['Bangla Chat', 'Flirting & Romance']
  );
  const [onlineVisibility, setOnlineVisibility] = useState<'online' | 'away' | 'stealth_invisible'>(
    user.onlineVisibility || 'online'
  );
  const [allowDiscoverability, setAllowDiscoverability] = useState<boolean>(user.allowDiscoverability !== false);
  const [dmPolicy, setDmPolicy] = useState<'everyone' | 'connections_only' | 'nobody'>(
    user.allowDirectMessages || 'everyone'
  );
  const [safeFilter, setSafeFilter] = useState(user.safeFilterEnabled);
  const [sounds, setSounds] = useState(user.notificationSounds);
  const [audioCallEnabled, setAudioCallEnabled] = useState<boolean>(user.audioCallEnabled !== false);
  const [videoCallEnabled, setVideoCallEnabled] = useState<boolean>(user.videoCallEnabled !== false);
  const [callerTune, setCallerTune] = useState<CallerTuneId>(() => normalizeCallerTune(user.callerTune, 'default'));
  const [ringtone, setRingtone] = useState<RingtoneId>(() => normalizeRingtone(user.ringtone, 'default'));
  const [previewingKind, setPreviewingKind] = useState<'caller_tune' | 'ringtone' | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Dirty-tracking to sync async session restoration without overwriting unsaved edits
  const [hasUnsavedIdentityChanges, setHasUnsavedIdentityChanges] = useState(false);
  const [hasUnsavedPrivacyChanges, setHasUnsavedPrivacyChanges] = useState(false);
  const lastSyncedUserIdRef = useRef<string>(user.id);
  const saveSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const identityFormRef = useRef<HTMLDivElement>(null);

  // Status feedback
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveSuccessMessage, setSaveSuccessMessage] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Avatar selection, preview & upload state
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [selectedAvatarFile, setSelectedAvatarFile] = useState<File | null>(null);
  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const avatarFileInputRef = useRef<HTMLInputElement>(null);

  // Blocked users & connections with explicit loading/error states
  const [blockedUsers, setBlockedUsers] = useState<BlockedUserEntry[]>([]);
  const [connections, setConnections] = useState<UserConnection[]>([]);
  const [loadingSocialData, setLoadingSocialData] = useState(false);
  const [socialDataError, setSocialDataError] = useState<string | null>(null);
  const [connectionActionMsg, setConnectionActionMsg] = useState<string | null>(null);
  const [connectionActionError, setConnectionActionError] = useState<string | null>(null);
  const [connectionBusyId, setConnectionBusyId] = useState<string | null>(null);
  const [profileModalMember, setProfileModalMember] = useState<UserProfileModalMember | null>(null);
  const [newBlockUsername, setNewBlockUsername] = useState('');
  const [blockActionMsg, setBlockActionMsg] = useState<string | null>(null);
  const [blockSubmitting, setBlockSubmitting] = useState(false);

  // Modals
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const [terminateModalOpen, setTerminateModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [terminating, setTerminating] = useState(false);
  const [terminationError, setTerminationError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  // Cleanup timers and previews on unmount
  const stopAudioPreview = useCallback(() => {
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
  }, []);

  const handleTogglePreview = useCallback(
    (kind: 'caller_tune' | 'ringtone', tuneId: CallerTuneId | RingtoneId) => {
      if (previewingKind === kind) {
        stopAudioPreview();
        return;
      }
      if (tuneId === 'off') {
        stopAudioPreview();
        return;
      }
      stopAudioPreview();
      const controller = getSharedCallAudioController();
      controller.startPreview(kind, tuneId, 4200);
      setPreviewingKind(kind);
      previewTimerRef.current = setTimeout(() => {
        setPreviewingKind(null);
        previewTimerRef.current = null;
      }, 4300);
    },
    [previewingKind, stopAudioPreview]
  );

  useEffect(() => {
    if (activeTab !== 'privacy') {
      stopAudioPreview();
    }
  }, [activeTab, stopAudioPreview]);

  useEffect(() => {
    return () => {
      if (saveSuccessTimerRef.current) {
        clearTimeout(saveSuccessTimerRef.current);
      }
      stopAudioPreview();
    };
  }, [stopAudioPreview]);

  useEffect(() => {
    return () => {
      if (avatarPreviewUrl && avatarPreviewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(avatarPreviewUrl);
      }
    };
  }, [avatarPreviewUrl]);

  useEffect(() => {
    const userChanged = lastSyncedUserIdRef.current !== user.id;
    if (userChanged) {
      lastSyncedUserIdRef.current = user.id;
      setHasUnsavedIdentityChanges(false);
      setHasUnsavedPrivacyChanges(false);
    }

    if (userChanged || !hasUnsavedIdentityChanges) {
      setNicknameInput(user.nickname);
      setBioInput(user.bio || '');
      if (user.interests && user.interests.length > 0) {
        setSelectedInterests(user.interests);
      }
    }

    if (userChanged || !hasUnsavedPrivacyChanges) {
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
  }, [user, hasUnsavedIdentityChanges, hasUnsavedPrivacyChanges]);

  const loadBlockedAndConnections = useCallback(async () => {
    if (!user.id || !hasActiveSession) return;
    setLoadingSocialData(true);
    setSocialDataError(null);
    try {
      const [blocks, connsRes] = await Promise.all([
        safetyService.getBlockedUsers(user.id),
        user.isGuest
          ? Promise.resolve({
              success: true,
              connections: [] as UserConnection[],
              error: undefined as string | undefined,
            })
          : safetyService.getConnectionsDetailed(),
      ]);
      setBlockedUsers(Array.isArray(blocks) ? blocks : []);
      if (!connsRes.success) {
        setSocialDataError(
          connsRes.error ||
            (language === 'bn'
              ? 'সংযোগ এবং ব্লক তালিকা লোড করতে সমস্যা হয়েছে।'
              : 'Unable to load your connections right now.')
        );
      } else {
        setConnections(Array.isArray(connsRes.connections) ? connsRes.connections : []);
      }
    } catch {
      setSocialDataError(
        language === 'bn'
          ? 'সংযোগ এবং ব্লক তালিকা লোড করতে সমস্যা হয়েছে।'
          : 'Unable to load your connections and safety lists right now.'
      );
    } finally {
      setLoadingSocialData(false);
    }
  }, [user.id, user.isGuest, hasActiveSession, language]);

  useEffect(() => {
    loadBlockedAndConnections();
    const handleConnectionsUpdated = () => {
      void loadBlockedAndConnections();
    };
    window.addEventListener('vx:connections-updated', handleConnectionsUpdated);
    return () => {
      window.removeEventListener('vx:connections-updated', handleConnectionsUpdated);
    };
  }, [loadBlockedAndConnections]);

  const triggerSaveSuccess = (customMsg?: string) => {
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
    }
    setSaveSuccessMessage(customMsg || null);
    setSaveSuccess(true);
    saveSuccessTimerRef.current = setTimeout(() => {
      setSaveSuccess(false);
      setSaveSuccessMessage(null);
    }, 3000);
  };

  const resetPendingAvatarSelection = () => {
    if (avatarPreviewUrl && avatarPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(avatarPreviewUrl);
    }
    setSelectedAvatarFile(null);
    setAvatarPreviewUrl(null);
    setIsDraggingFile(false);
    if (avatarFileInputRef.current) {
      avatarFileInputRef.current.value = '';
    }
  };

  const openAvatarModal = () => {
    setAvatarError(null);
    resetPendingAvatarSelection();
    setAvatarModalOpen(true);
  };

  const closeAvatarModal = () => {
    if (saving || uploadingAvatar) return;
    resetPendingAvatarSelection();
    setAvatarError(null);
    setAvatarModalOpen(false);
  };

  // Auth Protection: If no active session, present clean authentication requirement
  if (!hasActiveSession) {
    return (
      <div className="min-h-[75vh] flex items-center justify-center px-4 py-16">
        <SEOHead
          title={user.isGuest ? 'Guest Dashboard | ChatLustora' : 'Member Dashboard | ChatLustora'}
          description="Manage your ChatLustora profile, direct messages, privacy settings, and security controls."
          canonicalPath="/user/dashboard"
        />
        <div className="max-w-md w-full bg-white dark:bg-[#0d1322] border border-slate-200 dark:border-slate-800 rounded-3xl p-8 text-center shadow-xl space-y-6">
          <div className="w-16 h-16 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/50 flex items-center justify-center mx-auto text-rose-600 dark:text-rose-400">
            <Lock className="w-8 h-8" />
          </div>

          <div className="space-y-2">
            <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white tracking-tight">
              {language === 'bn' ? 'সদস্য ড্যাশবোর্ডে প্রবেশাধিকার সংরক্ষিত' : 'Member Dashboard Access'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              {language === 'bn'
                ? 'আপনার সংরক্ষিত প্রোফাইল, ব্যক্তিগত চ্যাট, উপস্থিতি এবং গোপনীয়তা সেটিংস অ্যাক্সেস করতে অনুগ্রহ করে সাইন ইন করুন।'
                : 'Please sign in or create an account to access your member dashboard, saved preferences, and private conversations.'}
            </p>
          </div>

          <div className="space-y-3 pt-2">
            <Button
              variant="primary"
              size="lg"
              fullWidth
              onClick={() => navigate('/')}
              className="bg-gradient-to-r from-rose-600 to-orange-500 hover:from-rose-700 hover:to-orange-600 font-bold"
            >
              <Lock className="w-4 h-4 mr-2" />
              <span>{language === 'bn' ? 'সাইন ইন করুন (হোমপেজ)' : 'Sign In on Homepage'}</span>
            </Button>

            <Button
              variant="secondary"
              size="lg"
              fullWidth
              onClick={() => navigate('/user/register')}
              className="border-slate-200 dark:border-slate-700"
            >
              <User className="w-4 h-4 mr-2 text-orange-500" />
              <span>{language === 'bn' ? 'নতুন অ্যাকাউন্ট খুলুন' : 'Create Free Account'}</span>
            </Button>

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-500">
              <span>{language === 'bn' ? 'নিবন্ধন ছাড়াই চ্যাট করতে চান? ' : 'Prefer no account? '}</span>
              <button
                type="button"
                onClick={() => navigate('/user/guest-entry')}
                className="font-bold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded"
              >
                {language === 'bn' ? 'গেস্ট হিসেবে প্রবেশ করুন' : 'Continue as Guest'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const toggleInterest = (interest: string) => {
    if (selectedInterests.includes(interest)) {
      setSelectedInterests(selectedInterests.filter((i) => i !== interest));
      setHasUnsavedIdentityChanges(true);
    } else {
      if (selectedInterests.length >= 6) return;
      setSelectedInterests([...selectedInterests, interest]);
      setHasUnsavedIdentityChanges(true);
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

  const handleSaveIdentity = async (e: React.FormEvent) => {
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
      // Submit nickname and bio together in one authenticated profile update request
      const prefRes = await updatePreferences({
        nickname: nicknameInput.trim(),
        bio: bioInput.trim(),
        interests: selectedInterests,
      });

      if (!prefRes.success) {
        setValidationError(prefRes.error || 'Failed to update identity profile.');
        return;
      }

      setHasUnsavedIdentityChanges(false);
      triggerSaveSuccess(
        language === 'bn' ? 'প্রোফাইল তথ্য সফলভাবে সংরক্ষিত হয়েছে!' : 'Profile identity saved successfully.'
      );
    } catch {
      setValidationError('Unexpected error while saving profile changes. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePrivacy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    setSaving(true);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      const prefRes = await updatePreferences({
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
        setValidationError(prefRes.error || 'Failed to update privacy settings.');
        return;
      }

      setHasUnsavedPrivacyChanges(false);
      triggerSaveSuccess(
        language === 'bn' ? 'গোপনীয়তা সেটিংস সংরক্ষিত হয়েছে!' : 'Privacy and safety preferences saved.'
      );
    } catch {
      setValidationError('Unexpected error while saving privacy settings. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleSelectAvatar = async (av: string) => {
    if (saving || uploadingAvatar) return;
    setSaving(true);
    setAvatarError(null);
    setValidationError(null);
    setSaveSuccess(false);

    try {
      const res = await setAvatar(av);
      if (!res.success) {
        const msg = res.error || 'Failed to update avatar.';
        setAvatarError(msg);
        return;
      }
      resetPendingAvatarSelection();
      setAvatarModalOpen(false);
      triggerSaveSuccess(
        language === 'bn' ? 'অ্যাভাটার সফলভাবে পরিবর্তন হয়েছে!' : 'Avatar updated and saved.'
      );
    } catch {
      setAvatarError('Unexpected error while updating avatar. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const stageAvatarFile = (file: File | undefined | null) => {
    if (!file) return;
    setAvatarError(null);

    const normalizedMime = (file.type || '').toLowerCase().trim();
    const isMimeValid = normalizedMime ? ALLOWED_AVATAR_MIME_TYPES.has(normalizedMime) : false;
    const isExtValid = ALLOWED_AVATAR_EXT_RE.test(file.name || '');

    if (normalizedMime === 'image/svg+xml' || /\.svg$/i.test(file.name || '')) {
      setAvatarError('SVG files are not permitted. Please upload a JPG, PNG, WebP, or GIF image.');
      resetPendingAvatarSelection();
      return;
    }

    if (!isMimeValid && !isExtValid) {
      setAvatarError('Unsupported image format. Allowed types: JPG, PNG, WebP, or GIF.');
      resetPendingAvatarSelection();
      return;
    }

    if (file.size <= 0) {
      setAvatarError('Selected file appears to be empty.');
      resetPendingAvatarSelection();
      return;
    }

    if (file.size > MAX_AVATAR_FILE_BYTES) {
      setAvatarError('File exceeds the 5 MB size limit. Please choose a smaller photo.');
      resetPendingAvatarSelection();
      return;
    }

    if (avatarPreviewUrl && avatarPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(avatarPreviewUrl);
    }
    const objectUrl = URL.createObjectURL(file);
    setSelectedAvatarFile(file);
    setAvatarPreviewUrl(objectUrl);
  };

  const handleAvatarFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    stageAvatarFile(file);
  };

  const handleSubmitAvatarUpload = async () => {
    if (!selectedAvatarFile || uploadingAvatar || saving) return;

    setUploadingAvatar(true);
    setAvatarError(null);
    setValidationError(null);
    setSaveSuccess(false);

    try {
      const res = await uploadAvatar(selectedAvatarFile);
      if (!res.success) {
        setAvatarError(res.error || 'Failed to upload profile picture. Previous picture preserved.');
        return;
      }
      resetPendingAvatarSelection();
      setAvatarModalOpen(false);
      triggerSaveSuccess(
        language === 'bn'
          ? 'প্রোফাইল ছবি সফলভাবে আপলোড এবং সংরক্ষিত হয়েছে!'
          : 'Profile picture uploaded and persisted successfully.'
      );
    } catch {
      setAvatarError('Unexpected error uploading profile picture. Your previous picture remains unchanged.');
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleUnblock = async (targetId: string) => {
    try {
      await safetyService.toggleBlockUser({
        blockerId: user.id,
        targetId,
        blocked: false,
      });
      setBlockedUsers((prev) => prev.filter((b) => b.targetId !== targetId));
      setBlockActionMsg('User unblocked successfully.');
      setTimeout(() => setBlockActionMsg(null), 2500);
    } catch {
      setValidationError('Unable to unblock user right now. Please try again.');
    }
  };

  const handleAddBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newBlockUsername.trim();
    if (!cleaned || blockSubmitting) return;

    setBlockSubmitting(true);
    try {
      await safetyService.toggleBlockUser({
        blockerId: user.id,
        targetId: cleaned.toLowerCase(),
        targetNickname: cleaned,
        blocked: true,
        reason: 'Manual user block via settings',
      });

      setBlockedUsers((prev) => [
        ...prev,
        {
          targetId: cleaned.toLowerCase(),
          targetNickname: cleaned,
          targetAvatar: '👤',
          blockedAt: new Date().toISOString(),
        },
      ]);
      setNewBlockUsername('');
      setBlockActionMsg('User added to block list.');
      setTimeout(() => setBlockActionMsg(null), 2500);
    } catch {
      setValidationError('Failed to add user to block list. Please try again.');
    } finally {
      setBlockSubmitting(false);
    }
  };

  const handleExportData = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const data = await safetyService.exportUserData(user.id);
      if (data) {
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `chatlustora_member_export_${user.nickname.toLowerCase()}_${Date.now()}.json`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      } else {
        setValidationError('Could not generate archive at this moment.');
      }
    } catch {
      setValidationError('Failed to export personal archive.');
    } finally {
      setExporting(false);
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

  const handleLogout = async () => {
    setTerminating(true);
    setTerminationError(null);
    try {
      const res = await logout();
      if (res.success) {
        navigate('/');
      } else {
        setTerminationError(res.error || (language === 'bn' ? 'সাইন আউট ব্যর্থ হয়েছে।' : 'Sign out failed.'));
      }
    } catch (err: any) {
      setTerminationError(err?.message || (language === 'bn' ? 'সাইন আউট ব্যর্থ হয়েছে।' : 'Sign out failed.'));
    } finally {
      setTerminating(false);
    }
  };

  const handleConfirmTerminateGuest = async () => {
    if (terminating) return;
    setTerminating(true);
    setTerminationError(null);
    try {
      const res = await logout();
      if (res.success) {
        setTerminateModalOpen(false);
        navigate('/');
      } else {
        setTerminationError(
          res.error ||
            (language === 'bn'
              ? 'গেস্ট সেশন সমাপ্ত করতে ব্যর্থ হয়েছে। অনুগ্রহ করে পুনরায় চেষ্টা করুন।'
              : 'Failed to terminate guest session. Please try again.')
        );
      }
    } catch (err: any) {
      setTerminationError(
        err?.message ||
          (language === 'bn' ? 'সার্ভারে সংযোগে ত্রুটি।' : 'Network error during session revocation.')
      );
    } finally {
      setTerminating(false);
    }
  };

  const ageStatusText = is18Verified && user.verificationMethod === 'third_party_id'
    ? '18+ Verified'
    : ageDeclarationAccepted || user.ageDeclarationAccepted
    ? '18+ Confirmed'
    : 'Age Confirmation Pending';

  const accountTypeText = user.isGuest ? 'Guest Session' : 'Registered Member';
  const isMemberOnlyLocked = (perm: 'VOICE_VIDEO' | 'ACCOUNT_SETTINGS') => !hasPermission(perm);

  const acceptedConnections = connections.filter((c) => c.status === 'accepted');
  const incomingRequests = connections.filter(
    (c) => c.status === 'pending' && c.recipientId === user.id
  );
  const sentRequests = connections.filter(
    (c) => c.status === 'pending' && c.requesterId === user.id
  );

  const handleRespondConnectionRequest = async (connectionId: string, accept: boolean, partnerName: string) => {
    if (connectionBusyId) return;
    setConnectionBusyId(connectionId);
    setConnectionActionError(null);
    setConnectionActionMsg(null);
    try {
      const res = await safetyService.respondConnectionDetailed(connectionId, accept);
      if (!res.success) {
        setConnectionActionError(res.error || 'Failed to update friend request.');
        return;
      }
      await loadBlockedAndConnections();
      window.dispatchEvent(new CustomEvent('vx:connections-updated'));
      setConnectionActionMsg(
        accept
          ? `Accepted friend request from ${partnerName}.`
          : `Declined friend request from ${partnerName}.`
      );
    } finally {
      setConnectionBusyId(null);
    }
  };

  const handleCancelOrRemoveConnection = async (
    connectionId: string,
    mode: 'cancel' | 'remove',
    partnerName: string
  ) => {
    if (connectionBusyId) return;
    setConnectionBusyId(connectionId);
    setConnectionActionError(null);
    setConnectionActionMsg(null);
    try {
      const res = await safetyService.cancelOrRemoveConnection(connectionId);
      if (!res.success) {
        setConnectionActionError(res.error || 'Failed to update friend connection.');
        return;
      }
      setConnections((prev) => prev.filter((c) => c.id !== connectionId));
      await loadBlockedAndConnections();
      window.dispatchEvent(new CustomEvent('vx:connections-updated'));
      setConnectionActionMsg(
        mode === 'cancel'
          ? `Cancelled friend request to ${partnerName}.`
          : `Removed ${partnerName} from your friends list.`
      );
    } finally {
      setConnectionBusyId(null);
    }
  };

  const handleOpenConnectionProfile = async (partner: {
    id: string;
    nickname: string;
    avatar: string;
    gender?: string;
  }) => {
    setConnectionActionError(null);
    setProfileModalMember({
      id: partner.id,
      nickname: partner.nickname,
      avatar: partner.avatar,
      gender: partner.gender,
      isGuest: false,
    });
    const res = await safetyService.getParticipantProfilePreview(partner.id);
    if (res.success && res.profile) {
      setProfileModalMember((prev) => {
        if (!prev || prev.id !== partner.id) return prev;
        return {
          ...prev,
          ...res.profile,
        };
      });
    }
  };

  const visibleTabs = [
    {
      id: 'overview' as const,
      label: language === 'bn' ? 'প্রোফাইল ও সারসংক্ষেপ' : 'Overview & Profile',
      icon: User,
      permission: 'PUBLIC_CHAT' as const,
      count: null as number | null,
    },
    {
      id: 'privacy' as const,
      label: language === 'bn' ? 'গোপনীয়তা ও দৃশ্যমানতা' : 'Privacy & Calls',
      icon: Eye,
      permission: 'ACCOUNT_SETTINGS' as const,
      count: null as number | null,
    },
    {
      id: 'blocked' as const,
      label: language === 'bn' ? 'ব্লক তালিকা' : 'Blocked Users',
      icon: UserX,
      permission: 'ACCOUNT_SETTINGS' as const,
      count: blockedUsers.length,
    },
    {
      id: 'connections' as const,
      label: language === 'bn' ? 'বন্ধু সংযোগ' : 'Connections',
      icon: Users,
      permission: 'ACCOUNT_SETTINGS' as const,
      count: acceptedConnections.length + incomingRequests.length,
    },
    {
      id: 'data' as const,
      label: language === 'bn' ? 'ডাটা ও অ্যাকাউন্ট' : 'Data & Account',
      icon: Download,
      permission: 'ACCOUNT_SETTINGS' as const,
      count: null as number | null,
    },
  ].filter((tab) => hasPermission(tab.permission as any));

  const scrollToIdentityForm = () => {
    setActiveTab('overview');
    setTimeout(() => {
      identityFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  };

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6 font-sans">
      <SEOHead
        title={user.isGuest ? 'Guest Dashboard | ChatLustora' : 'Member Dashboard | ChatLustora'}
        description="Manage your ChatLustora profile, direct messages, privacy settings, and security controls."
        canonicalPath="/user/dashboard"
      />

      {/* Dashboard Header Bar */}
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200 dark:border-slate-800/80">
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
            {user.isGuest
              ? language === 'bn'
                ? 'গেস্ট হাব'
                : 'Guest Space'
              : language === 'bn'
              ? 'সদস্য ড্যাশবোর্ড'
              : 'Member Dashboard'}
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white tracking-tight truncate">
            {language === 'bn' ? `স্বাগতম, ${user.nickname}` : `Welcome back, ${user.nickname}`}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={user.isGuest ? 'text-amber-600 dark:text-amber-400 font-semibold' : 'text-emerald-600 dark:text-emerald-400 font-semibold'}>
              {accountTypeText}
            </span>
            <span aria-hidden="true">·</span>
            <span>{ageStatusText}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate max-w-[240px]">
              {user.email ? user.email : `Session ${user.id ? user.id.slice(0, 8) : 'active'}`}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => navigate('/messages')}
            className="cursor-pointer"
          >
            <MessageSquare className="w-4 h-4 mr-1.5 text-violet-500" />
            <span>{language === 'bn' ? 'মেসেজ বক্স' : 'Messages'}</span>
          </Button>

          {hasPermission('ACCOUNT_SETTINGS') && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setActiveTab('privacy')}
              className="cursor-pointer"
            >
              <Settings className="w-4 h-4 mr-1.5 text-slate-400" />
              <span>{language === 'bn' ? 'গোপনীয়তা' : 'Privacy'}</span>
            </Button>
          )}

          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (user.isGuest) {
                setTerminationError(null);
                setTerminateModalOpen(true);
              } else {
                handleLogout();
              }
            }}
            disabled={terminating}
            className="text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
          >
            <LogOut className="w-4 h-4 mr-1.5" />
            <span>
              {user.isGuest
                ? language === 'bn'
                  ? 'সেশন সমাপ্ত'
                  : 'End Session'
                : language === 'bn'
                ? 'সাইন আউট'
                : 'Sign Out'}
            </span>
          </Button>
        </div>
      </header>

      {/* Guest Session Notice (Only shown for active guests) */}
      {user.isGuest && (
        <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-amber-900 dark:text-amber-200">
                {language === 'bn' ? 'অস্থায়ী গেস্ট সেশন সক্রিয়' : 'Temporary Guest Session Active'}
              </h2>
              <p className="text-xs text-amber-700 dark:text-amber-300/90 mt-0.5 leading-relaxed">
                {language === 'bn'
                  ? `আপনি বর্তমানে গেস্ট (${user.nickname}) হিসেবে ব্রাউজ করছেন। স্থায়ী প্রোফাইল ও সম্পূর্ণ সদস্য সুবিধা পেতে অ্যাকাউন্ট তৈরি করুন।`
                  : `You are currently active as guest ${user.nickname}. Create a permanent account to reserve your nickname, unlock video calls & DMs, and keep your bio synced.`}
              </p>
            </div>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => navigate('/user/register')}
            className="bg-amber-600 hover:bg-amber-700 text-white shrink-0 font-bold"
          >
            <span>{language === 'bn' ? 'অ্যাকাউন্ট তৈরি করুন' : 'Create Member Account'}</span>
            <ArrowRight className="w-3.5 h-3.5 ml-1.5" />
          </Button>
        </div>
      )}

      {/* Profile Hero Card */}
      <section className="rounded-3xl bg-white dark:bg-[#0d1322] border border-slate-200 dark:border-slate-800/80 overflow-hidden shadow-xl shadow-slate-950/5 dark:shadow-black/40">
        <div className="h-24 sm:h-28 bg-gradient-to-r from-rose-600/20 via-violet-600/15 to-cyan-500/20 dark:from-rose-950/60 dark:via-[#161b33] dark:to-cyan-950/50 border-b border-slate-200/70 dark:border-slate-800/80 relative">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_30%,rgba(244,63,94,0.1),transparent_50%)]" />
        </div>
        <div className="px-6 sm:px-8 pb-6 -mt-12 sm:-mt-14 relative z-10">
          <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6">
            <div className="flex flex-col sm:flex-row sm:items-end gap-5 sm:gap-6 min-w-0">
              {/* Interactive Profile Avatar */}
              <div className="relative w-24 h-24 sm:w-28 sm:h-28 shrink-0">
                <button
                  type="button"
                  onClick={openAvatarModal}
                  className="w-full h-full rounded-3xl overflow-hidden border-4 border-white dark:border-[#0d1322] bg-slate-100 dark:bg-[#131b2e] shadow-xl group cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 motion-reduce:transition-none"
                  aria-label="Change profile picture or avatar"
                  title="Change profile picture or avatar"
                >
                  <AvatarView
                    avatar={user.avatar}
                    nickname={user.nickname}
                    fallback={user.isGuest ? '⚡' : '👤'}
                    className="w-full h-full text-5xl group-hover:scale-105 transition-transform duration-300 motion-reduce:transition-none"
                  />
                </button>
                <button
                  type="button"
                  onClick={openAvatarModal}
                  aria-label="Edit avatar"
                  className="absolute -bottom-1 -right-1 w-9 h-9 rounded-2xl bg-gradient-to-r from-rose-600 to-orange-500 hover:from-rose-700 hover:to-orange-600 text-white border-2 border-white dark:border-[#0d1322] flex items-center justify-center shadow-lg cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-transform hover:scale-110"
                  title="Change Photo"
                >
                  <Camera className="w-4 h-4" />
                </button>
              </div>

              {/* Member Identity Summary */}
              <div className="min-w-0 space-y-2 pt-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <h2 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white tracking-tight truncate">
                    {user.nickname}
                  </h2>
                  <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800/80 text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5 shadow-xs">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                    <span>{ageStatusText}</span>
                  </span>
                </div>

                <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 line-clamp-2 max-w-2xl leading-relaxed">
                  {user.bio && user.bio.trim().length > 0
                    ? user.bio
                    : language === 'bn'
                    ? 'এখনো কোনো বায়ো যোগ করা হয়নি — আপনার পছন্দ ও আগ্রহ শেয়ার করুন।'
                    : 'No bio added yet — share your conversation style and interests below.'}
                </p>

                <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-medium">
                  <span className="capitalize px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-[#131b2e] border border-slate-200/80 dark:border-slate-800">
                    {user.gender || 'Gender not set'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-[#131b2e] border border-slate-200/80 dark:border-slate-800 text-cyan-600 dark:text-cyan-400 font-semibold">
                    {onlineVisibility === 'stealth_invisible'
                      ? 'Invisible Presence'
                      : onlineVisibility === 'away'
                      ? 'Away Status'
                      : 'Online Visible'}
                  </span>
                  {selectedInterests.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="truncate max-w-md text-slate-600 dark:text-slate-300">
                        {selectedInterests.slice(0, 3).join(', ')}
                        {selectedInterests.length > 3 ? ` +${selectedInterests.length - 3} more` : ''}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Hero Primary Actions */}
            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={openAvatarModal}
                className="cursor-pointer font-semibold shadow-xs"
              >
                <Camera className="w-4 h-4 mr-1.5 text-cyan-500" />
                <span>{language === 'bn' ? 'ছবি পরিবর্তন' : 'Change Photo'}</span>
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={scrollToIdentityForm}
                className="cursor-pointer font-bold bg-gradient-to-r from-rose-600 to-orange-500 hover:from-rose-700 hover:to-orange-600 shadow-md shadow-rose-950/20"
              >
                <Edit3 className="w-4 h-4 mr-1.5" />
                <span>{language === 'bn' ? 'প্রোফাইল সম্পাদনা' : 'Edit Profile'}</span>
              </Button>
            </div>
          </div>

          {/* Quick Hub Navigation Cards — Strictly verified routes */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5 pt-6 mt-6 border-t border-slate-100 dark:border-slate-800/80">
            <button
              type="button"
              onClick={() => navigate('/rooms')}
              className="p-4 rounded-2xl bg-gradient-to-br from-slate-50 to-orange-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-orange-500/50 border border-slate-200/80 dark:border-slate-800 text-left transition-all group cursor-pointer shadow-sm hover:shadow-md"
            >
              <div className="w-9 h-9 rounded-xl bg-orange-100 dark:bg-orange-950/60 border border-orange-200 dark:border-orange-900/60 flex items-center justify-center text-orange-600 dark:text-orange-400 mb-2.5 group-hover:scale-110 transition-transform">
                <Compass className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Public Rooms</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">Join live chat lobbies</div>
            </button>

            <button
              type="button"
              onClick={() => navigate('/messages')}
              className="p-4 rounded-2xl bg-gradient-to-br from-slate-50 to-violet-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-violet-500/50 border border-slate-200/80 dark:border-slate-800 text-left transition-all group cursor-pointer shadow-sm hover:shadow-md"
            >
              <div className="w-9 h-9 rounded-xl bg-violet-100 dark:bg-violet-950/60 border border-violet-200 dark:border-violet-900/60 flex items-center justify-center text-violet-600 dark:text-violet-400 mb-2.5 group-hover:scale-110 transition-transform">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Private Messages</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">1-on-1 conversations</div>
            </button>

            <button
              type="button"
              onClick={() => !isMemberOnlyLocked('VOICE_VIDEO') && navigate('/av-chat')}
              disabled={isMemberOnlyLocked('VOICE_VIDEO')}
              className={`p-4 rounded-2xl border text-left transition-all group ${
                !isMemberOnlyLocked('VOICE_VIDEO')
                  ? 'bg-gradient-to-br from-slate-50 to-cyan-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-cyan-500/50 border-slate-200/80 dark:border-slate-800 cursor-pointer shadow-sm hover:shadow-md'
                  : 'bg-slate-100 dark:bg-slate-900/40 border-slate-200/50 dark:border-slate-800/50 opacity-60 cursor-not-allowed'
              }`}
              title={isMemberOnlyLocked('VOICE_VIDEO') ? 'Registered member feature' : 'Open Cam & Voice'}
            >
              <div className={`w-9 h-9 rounded-xl flex items-center justify-center mb-2.5 transition-transform ${!isMemberOnlyLocked('VOICE_VIDEO') ? 'bg-cyan-100 dark:bg-cyan-950/60 border border-cyan-200 dark:border-cyan-900/65 text-cyan-600 dark:text-cyan-400 group-hover:scale-110' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}`}>
                <Video className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Cam & Voice</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {isMemberOnlyLocked('VOICE_VIDEO') ? 'Members only' : 'Live audio & webcam'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => !isMemberOnlyLocked('VOICE_VIDEO') && navigate('/dating')}
              disabled={isMemberOnlyLocked('VOICE_VIDEO')}
              className={`p-4 rounded-2xl border text-left transition-all group ${
                !isMemberOnlyLocked('VOICE_VIDEO')
                  ? 'bg-gradient-to-br from-slate-50 to-rose-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-rose-500/50 border-slate-200/80 dark:border-slate-800 cursor-pointer shadow-sm hover:shadow-md'
                  : 'bg-slate-100 dark:bg-slate-900/40 border-slate-200/50 dark:border-slate-800/50 opacity-60 cursor-not-allowed'
              }`}
              title={isMemberOnlyLocked('VOICE_VIDEO') ? 'Registered member feature' : 'Open Dating & Flirt'}
            >
              <div className={`w-9 h-9 rounded-xl flex items-center justify-center mb-2.5 transition-transform ${!isMemberOnlyLocked('VOICE_VIDEO') ? 'bg-rose-100 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900/60 text-rose-600 dark:text-rose-400 group-hover:scale-110' : 'bg-slate-200 dark:bg-slate-800 text-slate-400'}`}>
                <Heart className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Dating & Flirt</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {isMemberOnlyLocked('VOICE_VIDEO') ? 'Members only' : '18+ singles matching'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => navigate('/videos')}
              className="p-4 rounded-2xl bg-gradient-to-br from-slate-50 to-amber-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-amber-500/50 border border-slate-200/80 dark:border-slate-800 text-left transition-all group cursor-pointer shadow-sm hover:shadow-md"
            >
              <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-900/60 flex items-center justify-center text-amber-600 dark:text-amber-400 mb-2.5 group-hover:scale-110 transition-transform">
                <Film className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Video Gallery</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">Browse & upload clips</div>
            </button>

            <button
              type="button"
              onClick={() => navigate('/safety')}
              className="p-4 rounded-2xl bg-gradient-to-br from-slate-50 to-emerald-50/40 dark:from-[#131b2e] dark:to-[#19233c]/60 hover:border-emerald-500/50 border border-slate-200/80 dark:border-slate-800 text-left transition-all group cursor-pointer shadow-sm hover:shadow-md"
            >
              <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900/60 flex items-center justify-center text-emerald-600 dark:text-emerald-400 mb-2.5 group-hover:scale-110 transition-transform">
                <Shield className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">Safety Center</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">Guidelines & reporting</div>
            </button>
          </div>
        </div>
      </section>

      {/* Responsive Tab Navigation */}
      <nav
        aria-label="Dashboard sections"
        className="flex rounded-2xl bg-slate-100 dark:bg-[#0d1322] p-1.5 border border-slate-200 dark:border-slate-800 gap-1 overflow-x-auto"
      >
        {visibleTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              type="button"
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold rounded-xl transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 ${
                isActive
                  ? 'bg-white dark:bg-[#19233c] text-rose-600 dark:text-rose-400 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{tab.label}</span>
              {tab.count !== null && (
                <span className="tabular-nums text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                  ({tab.count})
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Elevated Role Console Access Banner */}
      {user.role && (user.role as string) !== 'user' && (
        <div className="p-3.5 rounded-xl bg-violet-950/40 border border-violet-800/60 text-xs text-violet-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Shield className="w-4 h-4 text-violet-400 shrink-0" />
            <span className="font-medium">
              {user.role === 'super_user'
                ? 'Super User Governance Authority Active'
                : user.role === 'admin'
                ? 'Administrator Authority Active'
                : 'Staff Moderator Authority Active'}
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              navigate(
                user.role === 'super_user'
                  ? '/super-user/dashboard'
                  : user.role === 'admin'
                  ? '/admin/dashboard'
                  : '/moderator/dashboard'
              )
            }
            className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white font-semibold text-xs transition-colors shrink-0 cursor-pointer"
          >
            {user.role === 'super_user'
              ? 'Super User Console'
              : user.role === 'admin'
              ? 'Admin Console'
              : 'Moderator Console'}
          </button>
        </div>
      )}

      {/* Global Feedback Banners */}
      {saveSuccess && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2"
        >
          <CheckCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>
            {saveSuccessMessage ||
              (language === 'bn' ? 'সেটিংস সফলভাবে সংরক্ষিত হয়েছে!' : 'Settings updated and saved successfully!')}
          </span>
        </div>
      )}

      {validationError && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{validationError}</span>
          </div>
          <button
            type="button"
            onClick={() => setValidationError(null)}
            className="text-rose-500 hover:text-rose-700 dark:hover:text-rose-200 p-1 cursor-pointer"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {terminationError && !terminateModalOpen && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>{terminationError}</span>
        </div>
      )}

      {/* Tab 1: Overview & Identity (Clean 2-Column Layout) */}
      {activeTab === 'overview' && (
        <div ref={identityFormRef} className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Identity, Bio & Interests Form */}
          <div className="lg:col-span-7 bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-7 shadow-sm space-y-6">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900 dark:text-white">Identity, Pseudonym & Bio</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Customize how other participants see you in public rooms, profiles, and private messaging.
                </p>
              </div>
              {hasUnsavedIdentityChanges && (
                <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 shrink-0">
                  Unsaved changes
                </span>
              )}
            </div>

            <form onSubmit={handleSaveIdentity} className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                <div>
                  <label
                    htmlFor="dashboard-nickname"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5"
                  >
                    Chat Nickname
                  </label>
                  <input
                    id="dashboard-nickname"
                    type="text"
                    required
                    value={nicknameInput}
                    onChange={(e) => {
                      setNicknameInput(e.target.value);
                      setHasUnsavedIdentityChanges(true);
                    }}
                    placeholder="e.g. Dhaka_Explorer"
                    className="w-full bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
                  />
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 block">
                    Letters, numbers, and underscores only (3–24 chars).
                  </span>
                </div>

                <div>
                  <span className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                    Profile Picture
                  </span>
                  <div className="flex items-center gap-3 p-2 rounded-xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700">
                    <AvatarView
                      avatar={user.avatar}
                      nickname={user.nickname}
                      fallback={user.isGuest ? '⚡' : '👤'}
                      className="w-10 h-10 rounded-lg text-xl font-bold shrink-0"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
                        {user.avatar?.startsWith('/api/profile/avatar/') ? 'Uploaded Photo' : 'Preset Avatar'}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        JPG, PNG, WebP, GIF or Emoji
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={openAvatarModal}
                    >
                      Change
                    </Button>
                  </div>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="dashboard-bio"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider"
                  >
                    Bio / About Me
                  </label>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    {bioInput.length} / 250
                  </span>
                </div>
                <textarea
                  id="dashboard-bio"
                  rows={3}
                  value={bioInput}
                  onChange={(e) => {
                    setBioInput(e.target.value);
                    setHasUnsavedIdentityChanges(true);
                  }}
                  placeholder="Share your interests, hobbies, and conversation style..."
                  maxLength={250}
                  className="w-full bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 rounded-xl p-3 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500"
                />
              </div>

              {/* Interests Chips */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                    Interests & Matching Tags
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    {selectedInterests.length} / 6 selected
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {INTERESTS_OPTIONS.map((interest) => {
                    const selected = selectedInterests.includes(interest);
                    return (
                      <button
                        type="button"
                        key={interest}
                        onClick={() => toggleInterest(interest)}
                        aria-pressed={selected}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 ${
                          selected
                            ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-400 dark:border-rose-700 text-rose-700 dark:text-rose-300'
                            : 'bg-slate-50 dark:bg-[#131b2e] border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-600'
                        }`}
                      >
                        {interest}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="pt-2 flex justify-end">
                <Button type="submit" variant="primary" size="md" className="font-bold" disabled={saving}>
                  <Save className="w-4 h-4 mr-1.5" />
                  <span>{saving ? (language === 'bn' ? 'সংরক্ষণ হচ্ছে...' : 'Saving...') : 'Save Profile Changes'}</span>
                </Button>
              </div>
            </form>
          </div>

          {/* Right Column: Account Standing & Network Summary */}
          <div className="lg:col-span-5 space-y-6">
            {/* Account Summary Card */}
            <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 shadow-sm space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">Account & Safety Status</h2>
                <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0" />
              </div>

              <dl className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Account Tier</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white">{accountTypeText}</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">18+ Age Policy</dt>
                  <dd className="font-semibold text-emerald-600 dark:text-emerald-400">{ageStatusText}</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Direct Messages</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white">
                    {dmPolicy === 'everyone'
                      ? 'Everyone'
                      : dmPolicy === 'connections_only'
                      ? 'Connections Only'
                      : 'Disabled'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Content Filter</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white">
                    {safeFilter ? 'Active' : 'Off'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">Calling</dt>
                  <dd className="font-semibold text-slate-900 dark:text-white">
                    {user.isGuest
                      ? audioCallEnabled
                        ? 'Audio Only'
                        : 'Calls Off'
                      : audioCallEnabled && videoCallEnabled
                      ? 'Audio & Video'
                      : audioCallEnabled
                      ? 'Audio Only'
                      : videoCallEnabled
                      ? 'Video Only'
                      : 'Calls Off'}
                  </dd>
                </div>
              </dl>

              {hasPermission('ACCOUNT_SETTINGS') ? (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setActiveTab('privacy')}
                    className="text-xs font-semibold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer"
                  >
                    Configure Privacy & Calls
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/shop')}
                    className="text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Tag className="w-3.5 h-3.5 text-emerald-500" />
                    <span>Lustora Shop</span>
                  </button>
                </div>
              ) : null}
            </div>

            {/* Connections & Blocked Summary Card */}
            {hasPermission('ACCOUNT_SETTINGS') && (
              <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 shadow-sm space-y-4">
                <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white">Network & Safety Lists</h2>
                  <button
                    type="button"
                    onClick={loadBlockedAndConnections}
                    disabled={loadingSocialData}
                    className="text-slate-400 hover:text-slate-700 dark:hover:text-white p-1 rounded cursor-pointer disabled:opacity-50"
                    title="Refresh lists"
                    aria-label="Refresh connections and blocked list"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingSocialData ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {loadingSocialData ? (
                  <div className="space-y-3" aria-label="Loading social summary">
                    <div className="h-12 rounded-xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
                    <div className="h-12 rounded-xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
                  </div>
                ) : socialDataError ? (
                  <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 space-y-2">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{socialDataError}</span>
                    </div>
                    <Button type="button" variant="outline" size="sm" onClick={loadBlockedAndConnections}>
                      Retry
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setActiveTab('connections')}
                        className="p-3.5 rounded-2xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200/80 dark:border-slate-800 text-left hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
                      >
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Connections</div>
                        <div className="text-xl font-black text-slate-900 dark:text-white tabular-nums mt-0.5 flex items-baseline gap-2">
                          <span>{acceptedConnections.length}</span>
                          {incomingRequests.length > 0 && (
                            <span className="text-[11px] font-semibold text-amber-500">
                              +{incomingRequests.length} req
                            </span>
                          )}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setActiveTab('blocked')}
                        className="p-3.5 rounded-2xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200/80 dark:border-slate-800 text-left hover:border-slate-300 dark:hover:border-slate-700 transition-colors cursor-pointer"
                      >
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Blocked Users</div>
                        <div className="text-xl font-black text-slate-900 dark:text-white tabular-nums mt-0.5">
                          {blockedUsers.length}
                        </div>
                      </button>
                    </div>

                    {acceptedConnections.length > 0 ? (
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Recent Connections
                        </div>
                        <div className="space-y-2">
                          {acceptedConnections.slice(0, 3).map((c) => {
                            const partnerName = c.requesterId === user.id ? c.recipientNickname : c.requesterNickname;
                            const partnerAvatar = c.requesterId === user.id ? c.recipientAvatar : c.requesterAvatar;
                            const partnerId = c.requesterId === user.id ? c.recipientId : c.requesterId;
                            return (
                              <div
                                key={c.id}
                                className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200/70 dark:border-slate-800"
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <AvatarView
                                    avatar={partnerAvatar}
                                    nickname={partnerName}
                                    className="w-8 h-8 rounded-lg text-sm shrink-0"
                                  />
                                  <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                                    {partnerName}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => navigate('/messages', { partnerId })}
                                  className="text-[11px] font-semibold text-violet-600 dark:text-violet-400 hover:underline shrink-0 cursor-pointer"
                                >
                                  Message
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {incomingRequests.length > 0
                          ? `You have ${incomingRequests.length} incoming friend request(s) waiting in Connections.`
                          : 'No connections yet — say hello in Public Rooms to connect with members.'}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Privacy & Visibility */}
      {activeTab === 'privacy' && (
        <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4 flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-white">Privacy, Visibility & Direct Messages</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Control your presence visibility in room participant lists and who can initiate private DMs with you.
              </p>
            </div>
            {hasUnsavedPrivacyChanges && (
              <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 shrink-0">
                Unsaved changes
              </span>
            )}
          </div>

          <form onSubmit={handleSavePrivacy} className="space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
              <div>
                <label
                  htmlFor="privacy-visibility"
                  className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5"
                >
                  Online Visibility
                </label>
                <select
                  id="privacy-visibility"
                  value={onlineVisibility}
                  onChange={(e: any) => {
                    setOnlineVisibility(e.target.value);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-full bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
                >
                  <option value="online">Online (Visible in rooms & matchmaking)</option>
                  <option value="away">Away (Idle status indicator)</option>
                  <option value="stealth_invisible">Stealth / Invisible (Hide from public rosters)</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="privacy-dm-policy"
                  className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5"
                >
                  Private Direct Messages Policy
                </label>
                <select
                  id="privacy-dm-policy"
                  value={dmPolicy}
                  onChange={(e: any) => {
                    setDmPolicy(e.target.value);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-full bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
                >
                  <option value="everyone">Allow DMs from Everyone</option>
                  <option value="connections_only">Accepted Connections Only</option>
                  <option value="nobody">Disable All Incoming DMs</option>
                </select>
              </div>
            </div>

            <div className="space-y-4 pt-2 border-t border-slate-100 dark:border-slate-800">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowDiscoverability}
                  onChange={(e) => {
                    setAllowDiscoverability(e.target.checked);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-4 h-4 mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <div>
                  <span className="text-xs font-bold text-slate-900 dark:text-white block">
                    Allow Discoverability in Roulette & Dating Search
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    When enabled, other users can match with you in random roulette based on language and interest tags.
                  </span>
                </div>
              </label>

              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={safeFilter}
                  onChange={(e) => {
                    setSafeFilter(e.target.checked);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-4 h-4 mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <div>
                  <span className="text-xs font-bold text-slate-900 dark:text-white block">
                    Active Content Filter
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Automatically masks offensive words, profanity, and unwanted commercial spam.
                  </span>
                </div>
              </label>

              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={sounds}
                  onChange={(e) => {
                    setSounds(e.target.checked);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-4 h-4 mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <div>
                  <span className="text-xs font-bold text-slate-900 dark:text-white block">
                    Audio Notifications & Call Chimes
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Plays sound alerts when receiving new private messages or WebRTC video calls.
                  </span>
                </div>
              </label>
            </div>

            {/* Calling Preferences Section */}
            <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-4">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider">
                  {language === 'bn' ? 'কলের পছন্দসমূহ (Calling Preferences)' : 'Calling Preferences'}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  {language === 'bn'
                    ? 'আপনার অ্যাকাউন্টের জন্য অডিও এবং ভিডিও কলের প্রাপ্যতা স্বাধীনভাবে নিয়ন্ত্রণ করুন।'
                    : 'Independently enable or disable incoming and outgoing audio and video calls.'}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#131b2e] flex items-center justify-between cursor-pointer">
                  <div>
                    <span className="text-xs font-bold text-slate-900 dark:text-white block">
                      {language === 'bn' ? 'অডিও কল (Audio Calling)' : 'Audio Calling'}
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      Allow 1-on-1 voice calls
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={audioCallEnabled}
                    onChange={(e) => {
                      setAudioCallEnabled(e.target.checked);
                      setHasUnsavedPrivacyChanges(true);
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                  />
                </label>

                <label className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#131b2e] flex items-center justify-between cursor-pointer">
                  <div>
                    <span className="text-xs font-bold text-slate-900 dark:text-white block">
                      {language === 'bn' ? 'ভিডিও কল (Video Calling)' : 'Video Calling'}
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      {user.isGuest ? 'Member-only feature (locked)' : 'Allow 1-on-1 video calls'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    disabled={user.isGuest}
                    checked={!user.isGuest && videoCallEnabled}
                    onChange={(e) => {
                      if (!user.isGuest) {
                        setVideoCallEnabled(e.target.checked);
                        setHasUnsavedPrivacyChanges(true);
                      }
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 disabled:opacity-50"
                  />
                </label>
              </div>

              {/* Caller Tune & Ringtone Audio Personalization */}
              <div className="pt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Outgoing Caller Tune */}
                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#131b2e] space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <Music className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                        <span>{language === 'bn' ? 'আউটগোয়িং কলার টিউন' : 'Outgoing Caller Tune'}</span>
                      </span>
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 block mt-0.5">
                        {language === 'bn'
                          ? 'আপনি কাউকে কল করলে রিং হওয়ার সময় এটি শুনবেন।'
                          : 'Plays for you while your outgoing call rings.'}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label={language === 'bn' ? 'আউটগোয়িং কলার টিউন' : 'Outgoing Caller Tune'}
                      value={callerTune}
                      onChange={(e) => {
                        const next = normalizeCallerTune(e.target.value, 'default');
                        setCallerTune(next);
                        setHasUnsavedPrivacyChanges(true);
                        if (previewingKind === 'caller_tune') stopAudioPreview();
                      }}
                      className="flex-1 min-w-0 bg-white dark:bg-[#0d1322] border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-900 dark:text-white font-medium focus:outline-none focus:border-rose-500"
                    >
                      {CALLER_TUNE_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label[language === 'bn' ? 'bn' : 'en']}
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      variant="outline"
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

                {/* Incoming Ringtone */}
                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#131b2e] space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <Bell className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                        <span>{language === 'bn' ? 'ইনকামিং কলের রিংটোন' : 'Incoming Call Ringtone'}</span>
                      </span>
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 block mt-0.5">
                        {language === 'bn'
                          ? 'ইনকামিং কল রিং হওয়ার সময় বাজে (রিংটোন বন্ধ থাকলেও পপআপ দেখাবে)।'
                          : 'Plays while an incoming call arrives (independent of popups).'}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label={language === 'bn' ? 'ইনকামিং কলের রিংটোন' : 'Incoming Call Ringtone'}
                      value={ringtone}
                      onChange={(e) => {
                        const next = normalizeRingtone(e.target.value, 'default');
                        setRingtone(next);
                        setHasUnsavedPrivacyChanges(true);
                        if (previewingKind === 'ringtone') stopAudioPreview();
                      }}
                      className="flex-1 min-w-0 bg-white dark:bg-[#0d1322] border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-900 dark:text-white font-medium focus:outline-none focus:border-cyan-500"
                    >
                      {RINGTONE_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label[language === 'bn' ? 'bn' : 'en']}
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      variant="outline"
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

            <div className="pt-2 flex justify-end">
              <Button type="submit" variant="primary" size="md" className="font-bold" disabled={saving}>
                <Save className="w-4 h-4 mr-1.5" />
                <span>{saving ? (language === 'bn' ? 'সংরক্ষণ হচ্ছে...' : 'Saving...') : 'Save Privacy Settings'}</span>
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Tab 3: Blocked Users */}
      {activeTab === 'blocked' && (
        <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Blocked Participants</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Blocked users cannot send you private direct messages, view your presence, or match with you in roulette.
            </p>
          </div>

          <form onSubmit={handleAddBlock} className="flex flex-col sm:flex-row gap-2 max-w-md">
            <input
              type="text"
              value={newBlockUsername}
              onChange={(e) => setNewBlockUsername(e.target.value)}
              placeholder="Username to block..."
              className="flex-1 bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
            />
            <Button type="submit" variant="secondary" size="sm" disabled={blockSubmitting}>
              <UserX className="w-3.5 h-3.5 mr-1 text-rose-500" />
              <span>{blockSubmitting ? 'Blocking...' : 'Block'}</span>
            </Button>
          </form>

          {blockActionMsg && (
            <div className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">{blockActionMsg}</div>
          )}

          {loadingSocialData ? (
            <div className="space-y-3">
              <div className="h-14 rounded-2xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
              <div className="h-14 rounded-2xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
            </div>
          ) : socialDataError ? (
            <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{socialDataError}</span>
              <Button type="button" variant="outline" size="sm" onClick={loadBlockedAndConnections}>
                Retry
              </Button>
            </div>
          ) : blockedUsers.length === 0 ? (
            <div className="text-center py-8 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
              <UserX className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
              <div className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                Your block list is currently empty.
              </div>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {blockedUsers.map((b) => (
                <div key={b.targetId} className="py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <AvatarView
                      avatar={b.targetAvatar}
                      nickname={b.targetNickname}
                      className="w-9 h-9 rounded-xl text-sm shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-white truncate">{b.targetNickname}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        Blocked on {new Date(b.blockedAt).toLocaleDateString()}
                      </div>
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => handleUnblock(b.targetId)}>
                    Unblock
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: Connections */}
      {activeTab === 'connections' && (
        <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-white">Friend & Peer Connections</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Manage incoming friend requests, accepted friends, and pending sent requests.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={loadBlockedAndConnections}
                disabled={loadingSocialData}
              >
                <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loadingSocialData ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => navigate('/rooms')}>
                Explore Rooms
              </Button>
            </div>
          </div>

          {connectionActionMsg && (
            <div
              role="status"
              className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2"
            >
              <span>{connectionActionMsg}</span>
              <button
                type="button"
                onClick={() => setConnectionActionMsg(null)}
                className="text-emerald-600 dark:text-emerald-300 cursor-pointer"
                aria-label="Dismiss status"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {connectionActionError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2"
            >
              <span>{connectionActionError}</span>
              <button
                type="button"
                onClick={() => setConnectionActionError(null)}
                className="text-rose-600 dark:text-rose-300 cursor-pointer"
                aria-label="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {loadingSocialData ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" aria-label="Loading connections">
              <div className="h-16 rounded-2xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
              <div className="h-16 rounded-2xl bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
            </div>
          ) : socialDataError ? (
            <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
              <span>{socialDataError}</span>
              <Button type="button" variant="outline" size="sm" onClick={loadBlockedAndConnections}>
                Retry
              </Button>
            </div>
          ) : incomingRequests.length === 0 && acceptedConnections.length === 0 && sentRequests.length === 0 ? (
            <div className="text-center py-8 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl space-y-2">
              <Users className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto" />
              <div className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                No friend connections or requests yet. Meet people in public chat rooms!
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Incoming Friend Requests */}
              {incomingRequests.length > 0 && (
                <section className="space-y-3" aria-label="Incoming friend requests">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-cyan-600 dark:text-cyan-400 flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5" />
                      <span>Incoming Requests ({incomingRequests.length})</span>
                    </h3>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {incomingRequests.map((c) => {
                      const isBusy = connectionBusyId === c.id;
                      return (
                        <div
                          key={c.id}
                          className="p-3.5 rounded-2xl bg-cyan-50/50 dark:bg-cyan-950/20 border border-cyan-200 dark:border-cyan-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <AvatarView
                              avatar={c.requesterAvatar}
                              nickname={c.requesterNickname}
                              className="w-10 h-10 rounded-xl text-base shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                {c.requesterNickname}
                              </div>
                              <div className="text-[11px] text-cyan-700 dark:text-cyan-300 font-medium">
                                Incoming friend request
                              </div>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void handleOpenConnectionProfile({
                                  id: c.requesterId,
                                  nickname: c.requesterNickname,
                                  avatar: c.requesterAvatar,
                                  gender: c.requesterGender,
                                })
                              }
                            >
                              Profile
                            </Button>
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              disabled={isBusy || Boolean(connectionBusyId)}
                              onClick={() => void handleRespondConnectionRequest(c.id, true, c.requesterNickname)}
                            >
                              <Check className="w-3.5 h-3.5 mr-1" />
                              <span>{isBusy ? 'Saving...' : 'Accept'}</span>
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={isBusy || Boolean(connectionBusyId)}
                              onClick={() => void handleRespondConnectionRequest(c.id, false, c.requesterNickname)}
                            >
                              <X className="w-3.5 h-3.5 mr-1" />
                              <span>Reject</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Accepted Friends */}
              <section className="space-y-3" aria-label="Accepted friends">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <UserCheck className="w-3.5 h-3.5 text-emerald-500" />
                  <span>Friends ({acceptedConnections.length})</span>
                </h3>
                {acceptedConnections.length === 0 ? (
                  <div className="p-4 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    No accepted friends yet.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {acceptedConnections.map((c) => {
                      const isRequester = c.requesterId === user.id;
                      const partnerName = isRequester ? c.recipientNickname : c.requesterNickname;
                      const partnerAvatar = isRequester ? c.recipientAvatar : c.requesterAvatar;
                      const partnerId = isRequester ? c.recipientId : c.requesterId;
                      const partnerGender = isRequester ? c.recipientGender : c.requesterGender;
                      const isBusy = connectionBusyId === c.id;
                      return (
                        <div
                          key={c.id}
                          className="p-3.5 rounded-2xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <AvatarView
                              avatar={partnerAvatar}
                              nickname={partnerName}
                              className="w-10 h-10 rounded-xl text-base shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">{partnerName}</div>
                              <div className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">Friends</div>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void handleOpenConnectionProfile({
                                  id: partnerId,
                                  nickname: partnerName,
                                  avatar: partnerAvatar,
                                  gender: partnerGender,
                                })
                              }
                            >
                              Profile
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => navigate('/messages', { partnerId })}
                            >
                              <MessageSquare className="w-3.5 h-3.5 mr-1" />
                              <span>Message</span>
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isBusy || Boolean(connectionBusyId)}
                              onClick={() => void handleCancelOrRemoveConnection(c.id, 'remove', partnerName)}
                              className="text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-900/60"
                              title="Remove friend connection"
                            >
                              <UserMinus className="w-3.5 h-3.5 mr-1" />
                              <span>{isBusy ? 'Removing...' : 'Remove'}</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Sent Pending Requests */}
              {sentRequests.length > 0 && (
                <section className="space-y-3" aria-label="Sent friend requests">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    <span>Sent Requests ({sentRequests.length})</span>
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {sentRequests.map((c) => {
                      const isBusy = connectionBusyId === c.id;
                      return (
                        <div
                          key={c.id}
                          className="p-3.5 rounded-2xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/70 dark:border-amber-900/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <AvatarView
                              avatar={c.recipientAvatar}
                              nickname={c.recipientNickname}
                              className="w-10 h-10 rounded-xl text-base shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                                {c.recipientNickname}
                              </div>
                              <div className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold">
                                Pending Approval
                              </div>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void handleOpenConnectionProfile({
                                  id: c.recipientId,
                                  nickname: c.recipientNickname,
                                  avatar: c.recipientAvatar,
                                  gender: c.recipientGender,
                                })
                              }
                            >
                              Profile
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={isBusy || Boolean(connectionBusyId)}
                              onClick={() => void handleCancelOrRemoveConnection(c.id, 'cancel', c.recipientNickname)}
                            >
                              <X className="w-3.5 h-3.5 mr-1" />
                              <span>{isBusy ? 'Cancelling...' : 'Cancel'}</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 5: Data Governance & Account Control */}
      {activeTab === 'data' && (
        <div className="bg-white dark:bg-[#0d1322] rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Data Privacy, Export & Account Deletion</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Under GDPR, CCPA, and ChatLustora privacy policy, you maintain complete ownership of your data.
            </p>
          </div>

          <div className="space-y-4">
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white">Export Personal Data (JSON)</h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Download a machine-readable archive containing your account metadata, age declaration, and settings.
                </p>
              </div>
              <Button variant="secondary" size="sm" onClick={handleExportData} disabled={exporting}>
                <Download className="w-3.5 h-3.5 mr-1.5 text-orange-500" />
                <span>{exporting ? 'Exporting...' : 'Download Archive'}</span>
              </Button>
            </div>

            <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900/40 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-xs font-bold text-rose-900 dark:text-rose-300">Permanent Account Deletion</h3>
                <p className="text-[11px] text-rose-700 dark:text-rose-400 mt-0.5">
                  Permanently purge your account, reserved pseudonym, connection records, and settings from our servers.
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDeleteModalOpen(true)}
                className="text-rose-600 border-rose-300 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-950"
              >
                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                <span>Delete Account</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Enhanced Change Profile Picture & Avatar Modal */}
      {avatarModalOpen && (
        <Modal
          isOpen={avatarModalOpen}
          onClose={closeAvatarModal}
          title={language === 'bn' ? 'প্রোফাইল ছবি বাছাই করুন' : 'Update Profile Picture'}
          subtitle="Upload a photo (JPG, PNG, WebP, GIF) or choose a preset icon"
          size="lg"
        >
          <div className="space-y-4">
            {avatarError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2"
              >
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span>{avatarError}</span>
              </div>
            )}

            {/* Preview + Dropzone Upload Area */}
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-700/80 space-y-4">
              <div className="flex flex-col sm:flex-row items-center gap-4">
                <AvatarView
                  avatar={avatarPreviewUrl || user.avatar}
                  nickname={user.nickname}
                  fallback={user.isGuest ? '⚡' : '👤'}
                  className="w-20 h-20 rounded-2xl border border-slate-200 dark:border-slate-700 text-4xl shrink-0 shadow-sm"
                />

                <div className="flex-1 min-w-0 text-center sm:text-left space-y-1">
                  <div className="text-xs font-bold text-slate-900 dark:text-white">
                    {selectedAvatarFile ? 'Ready to Upload Preview' : 'Current Profile Picture'}
                  </div>
                  {selectedAvatarFile ? (
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 space-y-0.5">
                      <div className="truncate font-medium">{selectedAvatarFile.name}</div>
                      <div className="tabular-nums text-slate-500 dark:text-slate-400">
                        {formatBytes(selectedAvatarFile.size)} · {selectedAvatarFile.type || 'Image'}
                      </div>
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Select an image up to 5 MB. Animated GIFs, JPG, PNG, and WebP are supported.
                    </p>
                  )}
                </div>
              </div>

              <input
                ref={avatarFileInputRef}
                type="file"
                accept=".jpg,.jpeg,.png,.webp,.gif,image/jpeg,image/png,image/webp,image/gif"
                onChange={handleAvatarFileInputChange}
                className="hidden"
              />

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(true);
                }}
                onDragLeave={() => setIsDraggingFile(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(false);
                  const dropped = e.dataTransfer.files?.[0];
                  stageAvatarFile(dropped);
                }}
                onClick={() => !uploadingAvatar && !saving && avatarFileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !uploadingAvatar && !saving) {
                    e.preventDefault();
                    avatarFileInputRef.current?.click();
                  }
                }}
                className={`rounded-xl border-2 border-dashed p-4 text-center cursor-pointer transition-colors ${
                  isDraggingFile
                    ? 'border-cyan-500 bg-cyan-500/10'
                    : 'border-slate-300 dark:border-slate-700 hover:border-cyan-500/70 dark:hover:border-cyan-500/60'
                }`}
              >
                <ImageIcon className="w-6 h-6 text-cyan-500 mx-auto mb-1.5" />
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  {selectedAvatarFile ? 'Choose a different image' : 'Click or drop a photo here'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Max 5 MB · JPG, PNG, WebP, GIF
                </div>
              </div>

              {uploadingAvatar && (
                <div className="space-y-1.5" aria-live="polite">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-cyan-600 dark:text-cyan-400">
                    <span>Uploading and saving to your profile...</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div className="h-full w-2/3 bg-gradient-to-r from-cyan-500 to-rose-500 animate-pulse motion-reduce:animate-none" />
                  </div>
                </div>
              )}

              {selectedAvatarFile && (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={uploadingAvatar || saving}
                    onClick={resetPendingAvatarSelection}
                  >
                    Clear Selection
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={uploadingAvatar || saving}
                    onClick={handleSubmitAvatarUpload}
                    className="font-bold"
                  >
                    <Upload className="w-3.5 h-3.5 mr-1.5" />
                    <span>{uploadingAvatar ? 'Uploading Picture...' : 'Upload Picture'}</span>
                  </Button>
                </div>
              )}
            </div>

            {/* Preset Emoji Picker */}
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                Or Choose a Preset Avatar
              </div>
              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2.5">
                {GUEST_AVATARS.map((av) => (
                  <button
                    type="button"
                    key={av}
                    disabled={saving || uploadingAvatar}
                    onClick={() => handleSelectAvatar(av)}
                    className={`h-12 rounded-xl text-2xl flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 ${
                      user.avatar === av
                        ? 'bg-rose-100 dark:bg-rose-950/70 border-2 border-rose-500 shadow-sm'
                        : 'bg-slate-100 dark:bg-[#131b2e] border border-slate-200 dark:border-slate-800 hover:bg-slate-200 dark:hover:bg-slate-800'
                    }`}
                    aria-label={`Select preset avatar ${av}`}
                  >
                    {av}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && (
        <Modal
          isOpen={deleteModalOpen}
          onClose={() => !deleting && setDeleteModalOpen(false)}
          title="Confirm Permanent Deletion"
          subtitle="This action is irreversible."
        >
          <div className="space-y-4 py-2">
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Are you sure you want to permanently delete your account and all associated data? This will immediately purge your registered nickname, preferences, and connections.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <Button variant="secondary" size="sm" onClick={() => setDeleteModalOpen(false)} disabled={deleting}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="bg-rose-600 hover:bg-rose-700 text-white font-bold"
              >
                {deleting ? 'Deleting...' : 'Yes, Delete My Account'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* End Guest Session Modal */}
      {terminateModalOpen && (
        <Modal
          isOpen={terminateModalOpen}
          onClose={() => !terminating && setTerminateModalOpen(false)}
          title={language === 'bn' ? 'গেস্ট সেশন সমাপ্ত করুন' : 'End Guest Session'}
          subtitle={
            language === 'bn'
              ? 'আপনার অস্থায়ী সেশন সমাপ্ত এবং প্রত্যাহার করা হবে'
              : 'This will securely terminate and revoke your guest session.'
          }
        >
          <div className="space-y-4 py-2">
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {language === 'bn'
                ? 'আপনি কি নিশ্চিত যে আপনি আপনার গেস্ট সেশন সমাপ্ত করতে চান? এটি সার্ভার থেকে আপনার অস্থায়ী সেশন প্রত্যাহার করবে এবং এই ডিভাইস থেকে গেস্ট পরিচিতি মুছে ফেলবে। পুনরায় প্রবেশ করলে একটি নতুন সেশন তৈরি হবে।'
                : 'Are you sure you want to end your guest session? This will securely revoke your session on the server and remove your guest identity from this device. If you return, a new session will be created.'}
            </p>

            {terminationError && (
              <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span>{terminationError}</span>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setTerminateModalOpen(false)}
                disabled={terminating}
              >
                {language === 'bn' ? 'বাতিল' : 'Cancel'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleConfirmTerminateGuest}
                disabled={terminating}
                className="bg-rose-600 hover:bg-rose-700 text-white font-bold"
              >
                {terminating
                  ? language === 'bn'
                    ? 'সমাপ্ত হচ্ছে...'
                    : 'Ending Session...'
                  : language === 'bn'
                  ? 'হ্যাঁ, সেশন সমাপ্ত করুন'
                  : 'Yes, End Session'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Connection Profile Preview Modal */}
      {(() => {
        const resolved = profileModalMember
          ? resolveConnectionState({
              connections,
              currentUserId: user.id,
              targetUserId: profileModalMember.id,
              targetIsGuest: Boolean(profileModalMember.isGuest),
              blockedIds: blockedUsers.map((b) => b.targetId),
            })
          : { state: 'none' as const, connection: undefined };
        return (
          <UserProfileModal
            isOpen={Boolean(profileModalMember)}
            onClose={() => setProfileModalMember(null)}
            member={profileModalMember}
            onOpenPrivateChat={(partner) => navigate('/messages', { partnerId: partner.id })}
            onMention={() => navigate('/rooms')}
            onBlockUser={async (targetId, targetNickname) => {
              await safetyService.toggleBlockUser({
                blockerId: user.id,
                targetId,
                targetNickname,
                blocked: true,
              });
              await loadBlockedAndConnections();
            }}
            isCurrentUser={profileModalMember?.id === user.id}
            connectionState={resolved.state}
            connectionId={resolved.connection?.id}
            connectionLoading={Boolean(connectionBusyId && resolved.connection?.id === connectionBusyId)}
            connectionError={connectionActionError}
            isViewerGuest={Boolean(user.isGuest)}
            onCancelFriendRequest={(connId, m) => handleCancelOrRemoveConnection(connId, 'cancel', m.nickname)}
            onRespondFriendRequest={(connId, accept, m) => handleRespondConnectionRequest(connId, accept, m.nickname)}
            onRemoveFriend={(connId, m) => handleCancelOrRemoveConnection(connId, 'remove', m.nickname)}
          />
        );
      })()}

      {/* ExoClick Horizontal VAST Video Placement */}
      <HorizontalVastVideoAd className="my-6" />
    </div>
  );
};
