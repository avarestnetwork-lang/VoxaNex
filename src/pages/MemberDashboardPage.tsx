import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth, GUEST_AVATARS } from '../context/AuthContext';
import { safetyService } from '../services/safetyService';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { SEOHead } from '../components/common/SEOHead';
import { HorizontalVastVideoAd } from '../components/ads/HorizontalVastVideoAd';
import { BlockedUserEntry, UserConnection } from '../types';
import {
  User,
  Settings,
  Shield,
  ShieldCheck,
  ShieldAlert,
  Bell,
  Save,
  CheckCircle,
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
  MessageSquare,
  Compass,
  Heart,
  LogOut,
  ArrowRight,
  Clock,
  ExternalLink,
  Upload,
} from 'lucide-react';
import { AvatarView } from '../components/common/AvatarView';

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

export const MemberDashboardPage: React.FC = () => {
  const { navigate } = useRouter();
  const { language, t } = useLanguage();
  const {
    user,
    hasActiveSession,
    is18Verified,
    setAvatar,
    uploadAvatar,
    updatePreferences,
    logout,
    deleteAccount,
    hasPermission,
  } = useAuth();

  const [activeTab, setActiveTab] = useState<'overview' | 'identity' | 'privacy' | 'blocked' | 'connections' | 'data'>('overview');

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
  const [dmPolicy, setDmPolicy] = useState<'everyone' | 'connections_only' | 'nobody'>(user.allowDirectMessages || 'everyone');
  const [safeFilter, setSafeFilter] = useState(user.safeFilterEnabled);
  const [sounds, setSounds] = useState(user.notificationSounds);
  const [audioCallEnabled, setAudioCallEnabled] = useState<boolean>(user.audioCallEnabled !== false);
  const [videoCallEnabled, setVideoCallEnabled] = useState<boolean>(user.videoCallEnabled !== false);

  // Dirty-tracking to sync async session restoration without overwriting unsaved edits
  const [hasUnsavedIdentityChanges, setHasUnsavedIdentityChanges] = useState(false);
  const [hasUnsavedPrivacyChanges, setHasUnsavedPrivacyChanges] = useState(false);
  const lastSyncedUserIdRef = useRef<string>(user.id);
  const saveSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Status feedback
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const avatarFileInputRef = useRef<HTMLInputElement>(null);

  // Blocked users & connections
  const [blockedUsers, setBlockedUsers] = useState<BlockedUserEntry[]>([]);
  const [connections, setConnections] = useState<UserConnection[]>([]);
  const [newBlockUsername, setNewBlockUsername] = useState('');
  const [blockActionMsg, setBlockActionMsg] = useState<string | null>(null);

  // Modals
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const [terminateModalOpen, setTerminateModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [terminating, setTerminating] = useState(false);
  const [terminationError, setTerminationError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    return () => {
      if (saveSuccessTimerRef.current) {
        clearTimeout(saveSuccessTimerRef.current);
      }
    };
  }, []);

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
    }
  }, [user, hasUnsavedIdentityChanges, hasUnsavedPrivacyChanges]);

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

  // Auth Protection: If no active session, present clean authentication requirement
  if (!hasActiveSession) {
    return (
      <div className="min-h-[75vh] flex items-center justify-center px-4 py-16">
      <SEOHead
        title={user.isGuest ? "Guest Dashboard | ChatLustora" : "Member Dashboard | ChatLustora"}
        description="Manage your ChatLustora profile, direct messages, privacy settings, and security controls."
        canonicalPath="/user/dashboard"
      />
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-8 text-center shadow-xl space-y-6">
          <div className="w-16 h-16 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900/50 flex items-center justify-center mx-auto text-rose-600 dark:text-rose-400 shadow-inner">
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
                onClick={() => navigate('/user/guest-entry')}
                className="font-bold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer"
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
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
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
      });

      if (!prefRes.success) {
        setValidationError(prefRes.error || 'Failed to update privacy settings.');
        return;
      }

      setHasUnsavedPrivacyChanges(false);
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      setValidationError('Unexpected error while saving privacy settings. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleSelectAvatar = async (av: string) => {
    if (saving) return;
    setSaving(true);
    setAvatarError(null);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      const res = await setAvatar(av);
      if (!res.success) {
        const msg = res.error || 'Failed to update avatar.';
        setAvatarError(msg);
        setValidationError(msg);
        return;
      }
      setAvatarModalOpen(false);
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      const msg = 'Unexpected error while updating avatar. Please try again.';
      setAvatarError(msg);
      setValidationError(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleCustomAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setAvatarError('File exceeds 5 MB size limit.');
      return;
    }

    setUploadingAvatar(true);
    setAvatarError(null);
    setValidationError(null);
    setSaveSuccess(false);
    if (saveSuccessTimerRef.current) {
      clearTimeout(saveSuccessTimerRef.current);
      saveSuccessTimerRef.current = null;
    }

    try {
      const res = await uploadAvatar(file);
      if (!res.success) {
        setAvatarError(res.error || 'Failed to upload profile picture.');
        return;
      }
      setAvatarModalOpen(false);
      setSaveSuccess(true);
      saveSuccessTimerRef.current = setTimeout(() => setSaveSuccess(false), 2500);
    } catch {
      setAvatarError('Unexpected error uploading profile picture. Please try again.');
    } finally {
      setUploadingAvatar(false);
      if (avatarFileInputRef.current) avatarFileInputRef.current.value = '';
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
      link.download = `chatlustora_member_export_${user.nickname.toLowerCase()}_${Date.now()}.json`;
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
          (language === 'bn'
            ? 'সার্ভারে সংযোগে ত্রুটি।'
            : 'Network error during session revocation.')
      );
    } finally {
      setTerminating(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8 font-sans">
      <SEOHead
        title={user.isGuest ? "Guest Dashboard | ChatLustora" : "Member Dashboard | ChatLustora"}
        description="Manage your ChatLustora profile, direct messages, privacy settings, and security controls."
        canonicalPath="/user/dashboard"
      />

      {/* Guest Warning Banner if in Guest mode */}
      {user.isGuest && (
        <div className="p-4 sm:p-5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm animate-in fade-in">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300 shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-amber-900 dark:text-amber-200">
                {language === 'bn' ? 'অস্থায়ী গেস্ট সেশন সক্রিয়' : 'Temporary Guest Session Active'}
              </h2>
              <p className="text-xs text-amber-700 dark:text-amber-400 mt-0.5 leading-relaxed">
                {language === 'bn'
                  ? `আপনি বর্তমানে গেস্ট হিসেবে (${user.nickname}) চ্যাট করছেন। স্থায়ী হ্যান্ডেল সংরক্ষণ ও পূর্ণ সদস্য সুবিধার জন্য নিবন্ধন করুন।`
                  : `You are currently browsing as guest ${user.nickname}. Create a permanent account to keep your nickname reserved, save conversation history, and access all member tools.`}
              </p>
            </div>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => navigate('/user/register')}
            className="bg-amber-600 hover:bg-amber-700 text-white shrink-0 font-bold"
          >
            <span>{language === 'bn' ? 'স্থায়ী অ্যাকাউন্ট তৈরি করুন' : 'Create Member Account'}</span>
            <ArrowRight className="w-3.5 h-3.5 ml-1.5" />
          </Button>
        </div>
      )}

      {/* Member Profile Header Card */}
      <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
          <div className="flex items-center gap-5">
            {/* Avatar with click to change */}
            <div className="relative group">
              <div
                onClick={() => {
                  setAvatarError(null);
                  setAvatarModalOpen(true);
                }}
                className="w-20 h-20 rounded-2xl overflow-hidden flex items-center justify-center text-4xl shadow-md cursor-pointer group-hover:scale-105 transition-transform"
                title="Click to change avatar"
              >
                <AvatarView avatar={user.avatar} nickname={user.nickname} className="w-full h-full text-4xl" />
              </div>
              <button
                type="button"
                onClick={() => {
                  setAvatarError(null);
                  setAvatarModalOpen(true);
                }}
                className="absolute -bottom-1 -right-1 p-1 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 shadow-sm cursor-pointer"
                title="Change Avatar"
              >
                <Sparkles className="w-3 h-3 text-orange-500" />
              </button>
            </div>

            {/* Member Details */}
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight">
                  {user.nickname}
                </h1>
                <span
                  className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                    user.isGuest
                      ? 'bg-amber-100 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                      : 'bg-emerald-100 text-emerald-700 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                  }`}
                >
                  {user.isGuest ? 'Guest Session' : 'Registered Member'}
                </span>

                {(is18Verified || user.ageDeclarationAccepted) && (
                  <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800 flex items-center gap-1">
                    <ShieldCheck className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                    <span>{user.verificationMethod === 'third_party_id' ? '18+ Verified' : '18+ Confirmed'}</span>
                  </span>
                )}
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400">
                {user.email ? user.email : `Temporary ID: ${user.id || 'N/A'}`} ·{' '}
                <span className="capitalize">{user.gender || 'Not specified'}</span>
              </p>
            </div>
          </div>

          {/* Quick Header Actions */}
          <div className="flex flex-wrap items-center gap-2.5 self-stretch md:self-auto justify-end">
            <Button variant="secondary" size="sm" onClick={() => navigate('/messages')} className="cursor-pointer">
              <MessageSquare className="w-4 h-4 mr-1.5 text-violet-500" />
              <span>{language === 'bn' ? 'মেসেজ বক্স' : 'Direct Messages'}</span>
            </Button>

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
              className="text-slate-600 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
            >
              <LogOut className="w-4 h-4 mr-1.5" />
              <span>
                {user.isGuest
                  ? (language === 'bn' ? 'গেস্ট সেশন সমাপ্ত করুন (End Session)' : 'End Guest Session')
                  : (language === 'bn' ? 'সাইন আউট (Sign Out)' : 'Sign Out')}
              </span>
            </Button>
          </div>
        </div>

        {/* Quick Hub Navigation Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-6 mt-6 border-t border-slate-100 dark:border-slate-800">
          <button
            onClick={() => navigate('/rooms')}
            className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 hover:bg-orange-50 dark:hover:bg-orange-950/40 border border-slate-200/80 dark:border-slate-700 text-left transition-all group cursor-pointer"
          >
            <Compass className="w-5 h-5 text-orange-500 mb-2 group-hover:scale-110 transition-transform" />
            <div className="text-xs font-bold text-slate-900 dark:text-white">Public Rooms</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Explore 20+ live lobbies</div>
          </button>

          <button
            onClick={() => hasPermission('VOICE_VIDEO') && navigate('/dating')}
            disabled={!hasPermission('VOICE_VIDEO')}
            className={`p-3.5 rounded-2xl border transition-all group text-left ${
              hasPermission('VOICE_VIDEO')
                ? 'bg-slate-50 dark:bg-slate-800/60 hover:bg-rose-50 dark:hover:bg-rose-950/40 border-slate-200/80 dark:border-slate-700 cursor-pointer'
                : 'bg-slate-100 dark:bg-slate-900/40 border-slate-200/40 dark:border-slate-800/40 opacity-60 cursor-not-allowed'
            }`}
            title={!hasPermission('VOICE_VIDEO') ? 'Member only feature' : ''}
          >
            <Heart className={`w-5 h-5 mb-2 transition-transform ${hasPermission('VOICE_VIDEO') ? 'text-rose-500 group-hover:scale-110 fill-rose-500/20' : 'text-slate-400'}`} />
            <div className={`text-xs font-bold ${hasPermission('VOICE_VIDEO') ? 'text-slate-900 dark:text-white' : 'text-slate-500'}`}>Dating & Flirt</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">18+ Desi adult singles</div>
          </button>

          <button
            onClick={() => navigate('/messages')}
            className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 hover:bg-violet-50 dark:hover:bg-violet-950/40 border border-slate-200/80 dark:border-slate-700 text-left transition-all group cursor-pointer"
          >
            <MessageSquare className="w-5 h-5 text-violet-500 mb-2 group-hover:scale-110 transition-transform" />
            <div className="text-xs font-bold text-slate-900 dark:text-white">Direct Chat</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">End-to-end private DMs</div>
          </button>

          <button
            onClick={() => hasPermission('VOICE_VIDEO') && navigate('/voice-webcam')}
            disabled={!hasPermission('VOICE_VIDEO')}
            className={`p-3.5 rounded-2xl border transition-all group text-left ${
              hasPermission('VOICE_VIDEO')
                ? 'bg-slate-50 dark:bg-slate-800/60 hover:bg-cyan-50 dark:hover:bg-cyan-950/40 border-slate-200/80 dark:border-slate-700 cursor-pointer'
                : 'bg-slate-100 dark:bg-slate-900/40 border-slate-200/40 dark:border-slate-800/40 opacity-60 cursor-not-allowed'
            }`}
            title={!hasPermission('VOICE_VIDEO') ? 'Member only feature' : ''}
          >
            <Eye className={`w-5 h-5 mb-2 transition-transform ${hasPermission('VOICE_VIDEO') ? 'text-cyan-500 group-hover:scale-110' : 'text-slate-400'}`} />
            <div className={`text-xs font-bold ${hasPermission('VOICE_VIDEO') ? 'text-slate-900 dark:text-white' : 'text-slate-500'}`}>Cam & Voice</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Live video & audio chat</div>
          </button>

          <button
            onClick={() => hasPermission('ACCOUNT_SETTINGS') && navigate('/shop')}
            disabled={!hasPermission('ACCOUNT_SETTINGS')}
            className={`p-3.5 rounded-2xl border transition-all group text-left ${
              hasPermission('ACCOUNT_SETTINGS')
                ? 'bg-slate-50 dark:bg-slate-800/60 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border-slate-200/80 dark:border-slate-700 cursor-pointer'
                : 'bg-slate-100 dark:bg-slate-900/40 border-slate-200/40 dark:border-slate-800/40 opacity-60 cursor-not-allowed'
            }`}
            title={!hasPermission('ACCOUNT_SETTINGS') ? 'Member only feature' : ''}
          >
            <Tag className={`w-5 h-5 mb-2 transition-transform ${hasPermission('ACCOUNT_SETTINGS') ? 'text-emerald-500 group-hover:scale-110' : 'text-slate-400'}`} />
            <div className={`text-xs font-bold ${hasPermission('ACCOUNT_SETTINGS') ? 'text-slate-900 dark:text-white' : 'text-slate-500'}`}>Lustora Shop</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Custom avatars & perks</div>
          </button>

          <button
            onClick={() => navigate('/safety')}
            className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-left transition-all group cursor-pointer"
          >
            <Shield className="w-5 h-5 text-slate-500 mb-2 group-hover:scale-110 transition-transform" />
            <div className="text-xs font-bold text-slate-900 dark:text-white">Safety Center</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Rules, blocks & report</div>
          </button>
        </div>
      </div>

      {/* Tab Navigation */}
      <div className="flex rounded-2xl bg-slate-100 dark:bg-slate-800/70 p-1 border border-slate-200 dark:border-slate-700 gap-1 overflow-x-auto">
        {[
          { id: 'overview', label: language === 'bn' ? 'সারসংক্ষেপ' : 'Overview & Profile', icon: User, permission: 'PUBLIC_CHAT' },
          { id: 'privacy', label: language === 'bn' ? 'গোপনীয়তা ও দৃশ্যমানতা' : 'Privacy & Visibility', icon: Eye, permission: 'ACCOUNT_SETTINGS' },
          { id: 'blocked', label: `${language === 'bn' ? 'ব্লক তালিকা' : 'Blocked Users'} (${blockedUsers.length})`, icon: UserX, permission: 'ACCOUNT_SETTINGS' },
          { id: 'connections', label: `${language === 'bn' ? 'বন্ধু সংযোগ' : 'Connections'} (${connections.length})`, icon: Users, permission: 'ACCOUNT_SETTINGS' },
          { id: 'data', label: language === 'bn' ? 'ডাটা ও অ্যাকাউন্ট' : 'Data & Governance', icon: Download, permission: 'ACCOUNT_SETTINGS' },
        ].filter(tab => hasPermission(tab.permission as any)).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold rounded-xl transition-all cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-white dark:bg-slate-900 text-rose-600 dark:text-rose-400 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {saveSuccess && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2 animate-in fade-in">
          <CheckCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{language === 'bn' ? 'সেটিংস সফলভাবে সংরক্ষিত হয়েছে!' : 'Settings updated and saved successfully!'}</span>
        </div>
      )}

      {validationError && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>{validationError}</span>
        </div>
      )}

      {terminationError && !terminateModalOpen && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>{terminationError}</span>
        </div>
      )}

      {/* Tab 1: Overview & Identity */}
      {activeTab === 'overview' && (
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Identity, Pseudonym & Bio</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Customize how other participants see you in public rooms, dating profiles, and private messaging.
            </p>
          </div>

          <form onSubmit={handleSaveIdentity} className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                  Chat Nickname
                </label>
                <input
                  type="text"
                  required
                  value={nicknameInput}
                  onChange={(e) => {
                    setNicknameInput(e.target.value);
                    setHasUnsavedIdentityChanges(true);
                  }}
                  placeholder="e.g. Dhaka_Explorer"
                  className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
                />
                <span className="text-[11px] text-slate-500 mt-1 block">
                  Letters, numbers, and underscores only. Max 24 chars.
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                  Preferred Avatar
                </label>
                <div className="flex items-center gap-3">
                  <AvatarView avatar={user.avatar} nickname={user.nickname} className="w-10 h-10 rounded-xl text-xl font-bold" />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setAvatarError(null);
                      setAvatarModalOpen(true);
                    }}
                  >
                    Change Avatar
                  </Button>
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                Bio / About Me
              </label>
              <textarea
                rows={3}
                value={bioInput}
                onChange={(e) => {
                  setBioInput(e.target.value);
                  setHasUnsavedIdentityChanges(true);
                }}
                placeholder="Share your interests, hobbies, and conversation style..."
                maxLength={250}
                className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500"
              />
              <div className="text-right text-[11px] text-slate-500">{bioInput.length} / 250</div>
            </div>

            {/* Interests Chips */}
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2">
                Interests & Matching Tags (Up to 6)
              </label>
              <div className="flex flex-wrap gap-2">
                {INTERESTS_OPTIONS.map((interest) => {
                  const selected = selectedInterests.includes(interest);
                  return (
                    <button
                      type="button"
                      key={interest}
                      onClick={() => toggleInterest(interest)}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-all cursor-pointer ${
                        selected
                          ? 'bg-rose-50 dark:bg-rose-950/60 border-rose-400 text-rose-700 dark:text-rose-300 shadow-xs'
                          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-slate-300'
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
      )}

      {/* Tab 2: Privacy & Visibility */}
      {activeTab === 'privacy' && (
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Privacy, Visibility & Direct Messages</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Control your presence visibility in room participant lists and who can initiate private DMs with you.
            </p>
          </div>

          <form onSubmit={handleSavePrivacy} className="space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                  Online Visibility
                </label>
                <select
                  value={onlineVisibility}
                  onChange={(e: any) => {
                    setOnlineVisibility(e.target.value);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
                >
                  <option value="online">Online (Visible in rooms & matchmaking)</option>
                  <option value="away">Away (Idle status indicator)</option>
                  <option value="stealth_invisible">Stealth / Invisible (Hide from public rosters)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-1.5">
                  Private Direct Messages Policy
                </label>
                <select
                  value={dmPolicy}
                  onChange={(e: any) => {
                    setDmPolicy(e.target.value);
                    setHasUnsavedPrivacyChanges(true);
                  }}
                  className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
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
                <label className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 flex items-center justify-between cursor-pointer">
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

                <label className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 flex items-center justify-between cursor-pointer">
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
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Blocked Participants</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Blocked users cannot send you private direct messages, view your presence, or match with you in roulette.
            </p>
          </div>

          <form onSubmit={handleAddBlock} className="flex gap-2 max-w-md">
            <input
              type="text"
              value={newBlockUsername}
              onChange={(e) => setNewBlockUsername(e.target.value)}
              placeholder="Username to block..."
              className="flex-1 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500 font-semibold"
            />
            <Button type="submit" variant="secondary" size="sm">
              <UserX className="w-3.5 h-3.5 mr-1 text-rose-500" />
              <span>Block</span>
            </Button>
          </form>

          {blockActionMsg && (
            <div className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">{blockActionMsg}</div>
          )}

          {blockedUsers.length === 0 ? (
            <div className="text-center py-8 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
              <UserX className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
              <div className="text-xs font-semibold text-slate-500">Your block list is currently empty.</div>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {blockedUsers.map((b) => (
                <div key={b.targetId} className="py-3 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center font-bold text-sm">
                      {b.targetAvatar || '👤'}
                    </div>
                    <div>
                      <div className="text-xs font-bold text-slate-900 dark:text-white">{b.targetNickname}</div>
                      <div className="text-[10px] text-slate-400">Blocked on {new Date(b.blockedAt).toLocaleDateString()}</div>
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
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Friend & Peer Connections</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Mutually accepted connections can always initiate direct messages and view when you are online.
            </p>
          </div>

          {connections.length === 0 ? (
            <div className="text-center py-8 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
              <Users className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
              <div className="text-xs font-semibold text-slate-500">No connections yet. Meet people in public chat rooms!</div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {connections.map((c) => {
                const partnerName = c.requesterId === user.id ? c.recipientNickname : c.requesterNickname;
                const partnerAvatar = c.requesterId === user.id ? c.recipientAvatar : c.requesterAvatar;
                const partnerId = c.requesterId === user.id ? c.recipientId : c.requesterId;
                return (
                  <div key={c.id} className="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-orange-100 dark:bg-orange-950/60 flex items-center justify-center font-bold text-sm">
                        {partnerAvatar || '👤'}
                      </div>
                      <div>
                        <div className="text-xs font-bold text-slate-900 dark:text-white">{partnerName}</div>
                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold">Connected</div>
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => navigate('/messages', { partnerId })}
                    >
                      <MessageSquare className="w-3.5 h-3.5 mr-1" />
                      Chat
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 5: Data Governance & GDPR */}
      {activeTab === 'data' && (
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 shadow-sm space-y-6">
          <div className="border-b border-slate-100 dark:border-slate-800 pb-4">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Data Privacy, Export & Account Deletion</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Under GDPR, CCPA, and ChatLustora privacy policy, you maintain complete ownership of your data.
            </p>
          </div>

          <div className="space-y-4">
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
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

      {/* Change Avatar Modal */}
      {avatarModalOpen && (
        <Modal
          isOpen={avatarModalOpen}
          onClose={() => !saving && setAvatarModalOpen(false)}
          title="Choose Your Avatar"
          subtitle="Select an avatar icon for your profile and messages"
        >
          {avatarError && (
            <div className="mt-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
              <span>{avatarError}</span>
            </div>
          )}
          {/* Custom Picture Upload */}
          <div className="pt-2 pb-3 border-b border-slate-200 dark:border-slate-800">
            <input
              ref={avatarFileInputRef}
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
              onClick={() => avatarFileInputRef.current?.click()}
            >
              <Upload className="w-4 h-4 text-cyan-500" />
              <span>{uploadingAvatar ? 'Uploading Picture...' : 'Upload Profile Picture (JPG, PNG, WebP)'}</span>
            </Button>
            <span className="text-[10px] text-slate-500 text-center block mt-1">
              Maximum file size: 5 MB
            </span>
          </div>

          <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 pt-3">
            Or Choose Emoji Avatar
          </div>
          <div className="grid grid-cols-4 sm:grid-cols-6 gap-3 py-3">
            {GUEST_AVATARS.map((av) => (
              <button
                type="button"
                key={av}
                disabled={saving || uploadingAvatar}
                onClick={() => handleSelectAvatar(av)}
                className={`w-14 h-14 rounded-2xl text-2xl flex items-center justify-center transition-all cursor-pointer disabled:opacity-50 ${
                  user.avatar === av
                    ? 'bg-rose-100 dark:bg-rose-950 border-2 border-rose-500 scale-105 shadow-md'
                    : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {av}
              </button>
            ))}
          </div>
        </Modal>
      )}

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && (
        <Modal
          isOpen={deleteModalOpen}
          onClose={() => setDeleteModalOpen(false)}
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
          subtitle={language === 'bn' ? 'আপনার অস্থায়ী সেশন সমাপ্ত এবং প্রত্যাহার করা হবে' : 'This will securely terminate and revoke your guest session.'}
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
                  ? (language === 'bn' ? 'সমাপ্ত হচ্ছে...' : 'Ending Session...')
                  : (language === 'bn' ? 'হ্যাঁ, সেশন সমাপ্ত করুন' : 'Yes, End Session')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ExoClick Horizontal VAST Video Placement */}
      <HorizontalVastVideoAd className="my-6" />
    </div>
  );
};
