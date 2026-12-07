import React, { useState } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth, GUEST_AVATARS, getRandomGuestNickname } from '../context/AuthContext';
import { ROOMS_CONFIG } from '../config/voxanexConfig';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { AppLanguage, Room, UserGender } from '../types';
import { User, Shuffle, ArrowRight, Check, Lock, Mail, ShieldAlert, AlertTriangle, Sparkles, CheckCircle2, Globe, Github } from 'lucide-react';
import { SEOHead } from '../components/common/SEOHead';
import { AvatarView } from '../components/common/AvatarView';

export const GuestEntryPage: React.FC = () => {
  const { navigate, params, currentRoute } = useRouter();
  const { language, setLanguage, t } = useLanguage();
  const {
    user,
    hasActiveSession,
    isLoading,
    is18Verified,
    ageDeclarationAccepted,
    loginGuest,
    setAvatar,
    loginWithAccount,
    registerWithAccount,
    requestPasswordReset,
    verify18,
    confirmAgeDeclaration,
    revoke18,
  } = useAuth();

  // Determine target room from params
  const targetRoomSlug = params.targetRoom || params.roomId;
  const targetRoom: Room | undefined = ROOMS_CONFIG.find((r) => r.slug === targetRoomSlug);
  const hasAgeAccess = Boolean(
    is18Verified || user.is18Verified || ageDeclarationAccepted || user.ageDeclarationAccepted
  );
  const effectiveTargetIs18Plus = targetRoom ? targetRoom.is18Plus : Boolean(targetRoomSlug);
  const requiresAuthenticatedAgeGate =
    hasActiveSession &&
    (currentRoute === '/age-gate' || (Boolean(targetRoomSlug) && effectiveTargetIs18Plus && !hasAgeAccess));

  // Mode tabs: 'guest' | 'login' | 'register'
  const getTabFromRoute = (route: string): 'guest' | 'login' | 'register' => {
    if (route === '/user/register') return 'register';
    if (route === '/user/login') return 'login';
    if (route === '/user/guest-entry' || route === '/guest-entry' || route === '/age-gate') return 'guest';
    return 'guest';
  };

  const [activeTab, setActiveTab] = useState<'guest' | 'login' | 'register'>(() => getTabFromRoute(currentRoute));

  // Sync activeTab when currentRoute changes (e.g. browser back/forward or direct navigation)
  React.useEffect(() => {
    setActiveTab(getTabFromRoute(currentRoute));
  }, [currentRoute]);

  // Redirect already-authenticated sessions directly to permitted target room
  React.useEffect(() => {
    if (isLoading || !hasActiveSession || !targetRoomSlug) return;
    if (!effectiveTargetIs18Plus || hasAgeAccess) {
      navigate('/chat', { roomId: targetRoom?.slug || targetRoomSlug });
    }
  }, [isLoading, hasActiveSession, targetRoomSlug, targetRoom?.slug, effectiveTargetIs18Plus, hasAgeAccess, navigate]);

  const handleTabChange = (tab: 'guest' | 'login' | 'register') => {
    setActiveTab(tab);
    const nextParams = targetRoomSlug ? { targetRoom: targetRoomSlug } : undefined;
    if (tab === 'register') {
      navigate('/user/register', nextParams);
    } else if (tab === 'login') {
      navigate('/user/login', nextParams);
    } else {
      navigate('/user/guest-entry', nextParams);
    }
  };

  // Guest form state
  const [nickname, setNicknameState] = useState(user.nickname);
  const [selectedAvatar, setSelectedAvatar] = useState(user.avatar || GUEST_AVATARS[0]);
  const [gender, setGender] = useState<string>('prefer_not_to_say');
  const [age, setAge] = useState<string>('18');
  const [adultConfirmed, setAdultConfirmed] = useState(false);
  const [safetyPledge, setSafetyPledge] = useState(false);
  const [guestError, setGuestError] = useState<string | null>(null);

  // Account login/register state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [accountNickname, setAccountNickname] = useState('');
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Forgot password state
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetSuccess, setResetSuccess] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetLoading, setResetLoading] = useState(false);
  const resetInFlightRef = React.useRef(false);
  const resetCloseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (resetCloseTimerRef.current) {
        clearTimeout(resetCloseTimerRef.current);
      }
    };
  }, []);

  const handleRandomize = () => {
    setNicknameState(getRandomGuestNickname());
  };

  const handleGuestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanNick = nickname.trim();
    const isNumericAge = /^\d+$/.test(age);
    const parsedAge = isNumericAge ? parseInt(age, 10) : NaN;

    if (!cleanNick) {
      setGuestError(language === 'bn' ? 'অনুগ্রহ করে একটি নিকনেম লিখুন।' : 'Please enter a valid nickname.');
      return;
    }
    if (cleanNick.length < 3 || cleanNick.length > 24) {
      setGuestError(language === 'bn' ? 'নিকনেম ৩ থেকে ২৪ অক্ষরের মধ্যে হতে হবে।' : 'Nickname must be between 3 and 24 characters.');
      return;
    }
    if (!gender) {
      setGuestError(language === 'bn' ? 'অনুগ্রহ করে আপনার লিঙ্গ নির্বাচন করুন।' : 'Please select your gender.');
      return;
    }
    if (!age || !isNumericAge || isNaN(parsedAge) || parsedAge < 18 || parsedAge > 120) {
      setGuestError(
        language === 'bn' 
          ? 'অনুগ্রহ করে একটি বৈধ বয়স প্রদান করুন (১৮-১২০ এর মধ্যে এবং শুধুমাত্র সংখ্যা)।' 
          : 'Please provide a valid age (between 18 and 120, whole numbers only).'
      );
      return;
    }

    // Strict 18+ enforcement across ChatLustora adult community
    if (parsedAge < 18) {
      setGuestError(
        language === 'bn'
          ? 'চ্যাটলুস্টোরা (ChatLustora) শুধুমাত্র ১৮+ প্রাপ্তবয়স্কদের জন্য। আপনার ঘোষিত বয়স ১৮ বছরের কম হওয়ায় প্রবেশাধিকার সম্পূর্ণরূপে নিষিদ্ধ।'
          : 'ChatLustora is strictly an adult community for users aged 18 and older. Access is strictly prohibited for minors.'
      );
      return;
    }

    if (!adultConfirmed) {
      setGuestError(
        language === 'bn'
          ? 'চ্যাটলুস্টোরায় প্রবেশের পূর্বে আপনার বয়স ১৮ বা তার বেশি নিশ্চিত করে ঘোষণা দিন।'
          : 'You must confirm you are 18 years of age or older to enter ChatLustora.'
      );
      return;
    }

    if (!safetyPledge) {
      setGuestError(language === 'bn' ? 'আপনাকে কমিউনিটি আচরণবিধি মেনে চলতে হবে।' : 'Please accept the safety pledge.');
      return;
    }

    // Perform guest login with declared age consent & gender
    const loginRes = await loginGuest(cleanNick, language, gender, adultConfirmed);
    if (loginRes && !loginRes.success) {
      setGuestError(loginRes.error || (language === 'bn' ? 'অতিথি সেশন তৈরি করতে ব্যর্থ হয়েছে।' : 'Failed to create guest session on server.'));
      return;
    }
    setAvatar(selectedAvatar);

    if (adultConfirmed) {
      verify18();
    }

    // Navigate to target room or dashboard
    if (targetRoomSlug) {
      navigate('/chat', { roomId: targetRoom?.slug || targetRoomSlug });
    } else {
      navigate('/user/dashboard');
    }
  };

  const handleAccountSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountError(null);

    const identifier = email.trim();
    if (!identifier || !password) {
      setAccountError(language === 'bn' ? 'ইমেইল বা ইউজারনেম ও পাসওয়ার্ড দিন।' : 'Please provide email or username and password.');
      return;
    }

    if (activeTab === 'register') {
      if (!accountNickname.trim()) {
        setAccountError(language === 'bn' ? 'নিকনেম আবশ্যক।' : 'Permanent nickname is required.');
        return;
      }
      
      const isNumericAge = /^\d+$/.test(age);
      const parsedAge = isNumericAge ? parseInt(age, 10) : NaN;
      if (!gender) {
        setAccountError(language === 'bn' ? 'লিঙ্গ নির্বাচন আবশ্যক।' : 'Gender selection is required.');
        return;
      }
      if (!age || !isNumericAge || isNaN(parsedAge) || parsedAge < 18 || parsedAge > 120) {
        setAccountError(
          language === 'bn' 
            ? 'রেজিস্ট্রেশনের জন্য আপনার বয়স কমপক্ষে ১৮ হতে হবে (১৮-১২০ এর মধ্যে এবং শুধুমাত্র সংখ্যা)।' 
            : 'You must be at least 18 years old to register (between 18 and 120, whole numbers only).'
        );
        return;
      }

      if (!adultConfirmed) {
        setAccountError(
          language === 'bn'
            ? 'চ্যাটলুস্টোরায় প্রবেশের পূর্বে আপনার বয়স ১৮ বা তার বেশি নিশ্চিত করে ঘোষণা দিন।'
            : 'You must confirm you are 18 years of age or older to enter ChatLustora.'
        );
        return;
      }

      if (!safetyPledge) {
        setAccountError(language === 'bn' ? 'আপনাকে কমিউনিটি আচরণবিধি মেনে চলতে হবে।' : 'Please accept the safety pledge.');
        return;
      }
    } else if (effectiveTargetIs18Plus && !adultConfirmed) {
      setAccountError(
        language === 'bn'
          ? 'চ্যাটলুস্টোরায় প্রবেশের পূর্বে আপনার বয়স ১৮ বা তার বেশি নিশ্চিত করে ঘোষণা দিন।'
          : 'You must confirm you are 18 years of age or older to enter ChatLustora.'
      );
      return;
    }

    setLoading(true);
    setAccountNotice(null);
    try {
      if (activeTab === 'register') {
        const res = await registerWithAccount(identifier, password, accountNickname.trim(), gender, adultConfirmed);
        if (!res.success) {
          setAccountError(res.error || 'Registration failed');
          setLoading(false);
          return;
        }

        if (res.requiresEmailConfirmation) {
          setLoading(false);
          setPassword('');
          setAccountNotice(
            res.message ||
              (language === 'bn'
                ? 'রেজিস্ট্রেশন সফল হয়েছে! আপনার ইমেইল চেক করে একাউন্ট ভেরিফাই করুন।'
                : 'Registration successful! Please check your email to confirm your account before signing in.')
          );
          setActiveTab('login');
          return;
        }

        if (adultConfirmed) {
          verify18();
        }

        setLoading(false);
        if (targetRoomSlug) {
          navigate('/chat', { roomId: targetRoom?.slug || targetRoomSlug });
        } else {
          navigate('/user/dashboard');
        }
        return;
      }

      // ACTIVE TAB: 'login' (UNIFIED LOGIN FOR ALL ROLES)
      // Phase 1: Check if credentials correspond to a staff session (Super User, Admin, Moderator)
      let staffVerifiedRole: 'super_user' | 'admin' | 'moderator' | null = null;
      try {
        const staffRes = await fetch('/api/admin/login', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: identifier,
            password,
          }),
        });

        if (staffRes.ok) {
          const staffData = (await staffRes.json().catch(() => ({}))) as {
            success?: boolean;
            user?: { role?: string; username?: string };
          };

          if (staffData.success) {
            // Verify session via /api/admin/me for server-enforced authority
            const meRes = await fetch('/api/admin/me', {
              credentials: 'same-origin',
              cache: 'no-store',
            });
            const meData = (await meRes.json().catch(() => ({}))) as {
              success?: boolean;
              user?: { role?: string; username?: string };
            };

            const candidateRole = meData.user?.role || staffData.user?.role;
            if (candidateRole === 'super_user' || candidateRole === 'admin' || candidateRole === 'moderator') {
              staffVerifiedRole = candidateRole;
            }
          }
        }
      } catch (staffErr) {
        // Non-staff or network edge error; fall through to standard member authentication
      }

      // If staff role was verified, execute role-based redirection to the appropriate separated dashboard
      if (staffVerifiedRole) {
        if (identifier.includes('@')) {
          loginWithAccount(identifier, password).catch(() => {});
        }

        setLoading(false);
        setPassword('');
        if (staffVerifiedRole === 'super_user') {
          navigate('/super-user/dashboard');
        } else if (staffVerifiedRole === 'admin') {
          navigate('/admin/dashboard');
        } else {
          navigate('/moderator/dashboard');
        }
        return;
      }

      // Phase 2: Standard Member / User Login via Supabase
      const res = await loginWithAccount(identifier, password);
      if (!res.success) {
        setAccountError(res.error || 'Authentication failed. Please verify your credentials.');
        setLoading(false);
        return;
      }

      if (adultConfirmed) {
        if (confirmAgeDeclaration) {
          const confirmRes = await confirmAgeDeclaration(true);
          if (!confirmRes.success) {
            setAccountError(
              confirmRes.error ||
                (language === 'bn'
                  ? '১৮+ বয়স নিশ্চিতকরণ সংরক্ষণ করতে ব্যর্থ হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
                  : 'Failed to save 18+ age declaration. Please try again.')
            );
            setLoading(false);
            return;
          }
        } else {
          verify18();
        }
      }

      setLoading(false);
      setPassword('');

      // Phase 3: Inspect authenticated user's server-verified profile role
      const memberRole = res.user?.role;
      if (memberRole === 'super_user') {
        navigate('/super-user/dashboard');
      } else if (memberRole === 'admin') {
        navigate('/admin/dashboard');
      } else if (memberRole === 'moderator') {
        navigate('/moderator/dashboard');
      } else if (targetRoomSlug) {
        navigate('/chat', { roomId: targetRoom?.slug || targetRoomSlug });
      } else {
        navigate('/user/dashboard');
      }
    } catch (err: any) {
      setLoading(false);
      setAccountError(err.message || 'Authentication error occurred.');
    }
  };

  const closeResetModal = () => {
    if (resetLoading) return;
    if (resetCloseTimerRef.current) {
      clearTimeout(resetCloseTimerRef.current);
      resetCloseTimerRef.current = null;
    }
    setResetModalOpen(false);
    setResetSuccess(false);
    setResetError(null);
  };

  const handlePasswordResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (resetInFlightRef.current || resetLoading) return;

    const trimmedEmail = resetEmail.trim();
    if (!trimmedEmail) {
      setResetError('Please enter your registered email address.');
      return;
    }

    resetInFlightRef.current = true;
    setResetLoading(true);
    setResetError(null);

    try {
      const res = await requestPasswordReset(trimmedEmail);
      if (res.success) {
        setResetSuccess(true);
        if (resetCloseTimerRef.current) {
          clearTimeout(resetCloseTimerRef.current);
        }
        resetCloseTimerRef.current = setTimeout(() => {
          setResetSuccess(false);
          setResetModalOpen(false);
          setResetEmail('');
          resetCloseTimerRef.current = null;
        }, 2500);
      } else {
        setResetError(res.error || 'Failed to send recovery email. Please try again.');
      }
    } catch {
      setResetError('Unable to send recovery email right now. Please try again.');
    } finally {
      resetInFlightRef.current = false;
      setResetLoading(false);
    }
  };

  const handleAuthenticatedAgeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const isNumericAge = /^\d+$/.test(age);
    const parsedAge = isNumericAge ? parseInt(age, 10) : NaN;

    if (!age || !isNumericAge || isNaN(parsedAge) || parsedAge < 18 || parsedAge > 120) {
      setGuestError(
        language === 'bn'
          ? 'অনুগ্রহ করে একটি বৈধ বয়স প্রদান করুন (১৮-১২০ এর মধ্যে এবং শুধুমাত্র সংখ্যা)।'
          : 'Please provide a valid age (between 18 and 120, whole numbers only).'
      );
      return;
    }

    if (!adultConfirmed) {
      setGuestError(
        language === 'bn'
          ? 'চ্যাটলুস্টোরায় প্রবেশের পূর্বে আপনার বয়স ১৮ বা তার বেশি নিশ্চিত করে ঘোষণা দিন।'
          : 'You must confirm you are 18 years of age or older to enter ChatLustora.'
      );
      return;
    }

    setGuestError(null);
    if (confirmAgeDeclaration) {
      setLoading(true);
      const confirmRes = await confirmAgeDeclaration(true);
      setLoading(false);
      if (!confirmRes.success) {
        setGuestError(
          confirmRes.error ||
            (language === 'bn'
              ? '১৮+ বয়স নিশ্চিতকরণ ব্যর্থ হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
              : 'Failed to confirm 18+ age declaration. Please try again.')
        );
        return;
      }
    } else {
      verify18();
    }

    if (targetRoomSlug) {
      navigate('/chat', { roomId: targetRoom?.slug || targetRoomSlug });
    } else {
      navigate('/user/dashboard');
    }
  };

  const handleRevokeAgeDeclaration = async () => {
    setGuestError(null);
    if (confirmAgeDeclaration) {
      setLoading(true);
      const res = await confirmAgeDeclaration(false);
      setLoading(false);
      if (!res.success) {
        setGuestError(
          res.error ||
            (language === 'bn'
              ? '১৮+ ঘোষণা বাতিল করতে ব্যর্থ হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
              : 'Failed to revoke 18+ age declaration. Please try again.')
        );
        return;
      }
    } else {
      revoke18();
    }
    setAdultConfirmed(false);
  };

  if (isLoading) {
    return (
      <div className="max-w-xl mx-auto px-4 sm:px-6 py-12">
        <div className="p-8 rounded-2xl border border-slate-800 bg-[#0d1322] text-center text-sm text-slate-400">
          Validating active session...
        </div>
      </div>
    );
  }

  if (requiresAuthenticatedAgeGate) {
    return (
      <div className="max-w-xl mx-auto px-4 sm:px-6 py-12">
        <SEOHead
          title={language === 'bn' ? '১৮+ বয়স নিশ্চিতকরণ – ChatLustora' : '18+ Age Confirmation – ChatLustora'}
          description="Confirm 18+ age eligibility for your active ChatLustora session."
          canonicalPath="/age-gate"
          noindex={true}
        />
        <div className="p-6 sm:p-8 rounded-2xl border border-slate-800 bg-[#0d1322] shadow-2xl space-y-6">
          {targetRoomSlug && (
            <div className="p-3.5 rounded-xl bg-orange-950/30 border border-orange-800/50 flex items-center justify-between text-xs text-orange-200">
              <div className="flex items-center gap-2">
                <span className="text-base select-none">💬</span>
                <div>
                  <span className="font-bold text-white block">
                    {targetRoom
                      ? language === 'bn'
                        ? `রুম: ${targetRoom.name.bn}`
                        : `Joining: ${targetRoom.name.en}`
                      : `Joining: ${targetRoomSlug}`}
                  </span>
                  <span className="text-[11px] text-orange-300">18+ Adult Gated Lounge</span>
                </div>
              </div>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-950/60 border border-rose-800 text-rose-300">
                18+ Only
              </span>
            </div>
          )}

          <div className="flex items-center justify-between p-3.5 rounded-xl bg-[#101728] border border-slate-800 text-xs">
            <div className="flex items-center gap-2.5">
              <AvatarView
                avatar={user.avatar}
                nickname={user.nickname}
                className="w-7 h-7 rounded-lg text-sm shrink-0"
              />
              <div>
                <div className="font-bold text-white">{user.nickname}</div>
                <div className="text-[11px] text-emerald-400">
                  {user.isGuest ? 'Active Guest Session' : 'Signed In Member Session'}
                </div>
              </div>
            </div>
            <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0" />
          </div>

          {!hasAgeAccess ? (
            <form onSubmit={handleAuthenticatedAgeSubmit} className="space-y-4">
              <div className="space-y-1">
                <h1 className="text-xl font-bold text-white">
                  {language === 'bn' ? '১৮+ বয়স নিশ্চিতকরণ প্রয়োজন' : '18+ Age Confirmation Required'}
                </h1>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {language === 'bn'
                    ? 'আপনার বর্তমান সেশনটি সক্রিয় রয়েছে। ১৮+ রুমে প্রবেশ করতে কেবল বয়স নিশ্চিত করুন।'
                    : 'Your existing session is preserved. Confirm your 18+ age eligibility below to continue directly into the room.'}
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  {language === 'bn' ? 'বয়স (বছর)' : 'Age (Years)'}
                </label>
                <input
                  type="number"
                  required
                  min={18}
                  max={120}
                  value={age}
                  onChange={(e) => {
                    setAge(e.target.value);
                    setGuestError(null);
                  }}
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-violet-500"
                />
              </div>

              <div className="p-3.5 rounded-xl border border-rose-950 bg-rose-950/20 space-y-2">
                <div className="flex items-center gap-1.5 text-rose-300 text-xs font-semibold">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>18+ Age Eligibility Requirement</span>
                </div>
                <label className="flex items-start gap-2.5 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={adultConfirmed}
                    onChange={(e) => {
                      setAdultConfirmed(e.target.checked);
                      setGuestError(null);
                    }}
                    className="w-4 h-4 mt-0.5 rounded border-slate-700 bg-slate-900 text-rose-600 focus:ring-rose-500"
                  />
                  <span className="text-xs text-slate-200">
                    I confirm under penalty of platform ban that I am 18 years of age or older.
                  </span>
                </label>
              </div>

              {guestError && (
                <div className="p-3 rounded-lg bg-rose-950/40 border border-rose-900 text-xs text-rose-300">
                  {guestError}
                </div>
              )}

              <div className="flex items-center gap-3">
                <Button type="button" variant="outline" size="md" onClick={() => navigate('/rooms')}>
                  Back to Rooms
                </Button>
                <Button type="submit" variant="primary" size="md" fullWidth disabled={loading}>
                  <span>{loading ? 'Confirming...' : targetRoom ? `Confirm & Join ${targetRoom.name.en}` : 'Confirm 18+ Eligibility'}</span>
                  <ArrowRight className="w-4 h-4 ml-2" />
                </Button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="p-3.5 rounded-xl border border-emerald-900/60 bg-emerald-950/20 text-xs text-emerald-200 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Your active session already has 18+ age confirmation enabled.</span>
              </div>
              {guestError && (
                <div className="p-3 rounded-lg bg-rose-950/40 border border-rose-900 text-xs text-rose-300">
                  {guestError}
                </div>
              )}
              <div className="flex flex-wrap gap-3">
                <Button type="button" variant="primary" size="sm" onClick={() => navigate('/rooms')}>
                  Browse Public Rooms
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => navigate('/user/dashboard')}>
                  Go to Dashboard
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loading}
                  onClick={handleRevokeAgeDeclaration}
                >
                  {loading ? 'Revoking...' : 'Revoke 18+ Declaration'}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-xl mx-auto px-4 sm:px-6 py-12">
      <div className="p-6 sm:p-8 rounded-2xl border border-slate-800 bg-[#0d1322] shadow-2xl space-y-6">
        
        {/* Target Room Destination Banner if joining a specific room */}
        {(targetRoom || targetRoomSlug) && (
          <div className="p-3.5 rounded-xl bg-orange-950/30 border border-orange-800/50 flex items-center justify-between text-xs text-orange-200">
            <div className="flex items-center gap-2">
              <span className="text-base select-none">💬</span>
              <div>
                <span className="font-bold text-white block">
                  {targetRoom
                    ? language === 'bn'
                      ? `রুম: ${targetRoom.name.bn}`
                      : `Joining: ${targetRoom.name.en}`
                    : `Joining: ${targetRoomSlug}`}
                </span>
                <span className="text-[11px] text-orange-300">
                  {effectiveTargetIs18Plus ? '18+ Adult Gated Lounge' : 'General Community Lounge'}
                </span>
              </div>
            </div>
            {effectiveTargetIs18Plus && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-950/60 border border-rose-800 text-rose-300">
                18+ Only
              </span>
            )}
          </div>
        )}

        {/* SEO & Header */}
        <SEOHead
          title={
            activeTab === 'register' ? (language === 'bn' ? 'অ্যাকাউন্ট তৈরি করুন – ChatLustora' : 'Create Account – ChatLustora') :
            activeTab === 'login' ? (language === 'bn' ? 'সাইন ইন – ChatLustora' : 'Sign In – ChatLustora') :
            (language === 'bn' ? 'প্রবেশ ও ১৮+ নিশ্চিতকরণ – ChatLustora' : 'Entry & 18+ Age Gate – ChatLustora')
          }
          description="Enter ChatLustora Bangla & Desi adult chatrooms with instant guest access or user account."
          canonicalPath={activeTab === 'register' ? '/user/register' : activeTab === 'login' ? '/user/login' : '/user/guest-entry'}
          noindex={true}
        />
        <div className="text-center space-y-2">
          <div className="w-14 h-14 mx-auto flex items-center justify-center select-none">
            <img
              src="/logo.png"
              alt="ChatLustora Logo"
              className="w-12 h-12 object-contain drop-shadow-[0_2px_12px_rgba(236,72,153,0.4)] hover:scale-105 transition-transform"
              width={48}
              height={48}
              loading="eager"
            />
          </div>
          <h1 className="text-2xl font-bold text-white tracking-tight">
            {language === 'bn' ? 'চ্যাটলুস্টোরায় স্বাগতম' : 'Welcome to ChatLustora'}
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 leading-relaxed max-w-md mx-auto">
            {language === 'bn'
              ? 'চ্যাটরুমে যোগ দিতে ১৮+ গেস্ট হিসেবে প্রবেশ করুন অথবা আপনার অ্যাকাউন্টে সাইন ইন করুন।'
              : 'Choose 18+ guest access for instant privacy or sign in with your registered account.'}
          </p>
        </div>

        {/* 3 Entry Choice Tabs */}
        <div className="flex p-1 bg-[#101728] rounded-xl border border-slate-800">
          <button
            type="button"
            onClick={() => handleTabChange('guest')}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
              activeTab === 'guest'
                ? 'bg-violet-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            {language === 'bn' ? 'গেস্ট প্রবেশ (Guest)' : 'Login as Guest'}
          </button>
          <button
            type="button"
            onClick={() => handleTabChange('login')}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
              activeTab === 'login'
                ? 'bg-violet-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            {language === 'bn' ? 'সদস্য লগইন (Member)' : 'Member Login'}
          </button>
          <button
            type="button"
            onClick={() => handleTabChange('register')}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
              activeTab === 'register'
                ? 'bg-violet-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            {language === 'bn' ? 'অ্যাকাউন্ট তৈরি (Register)' : 'Create Account'}
          </button>
        </div>

        {/* TAB 1: GUEST ACCESS */}
        {activeTab === 'guest' && (
          <form onSubmit={handleGuestSubmit} className="space-y-5">
            {/* Avatar Selector */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                {language === 'bn' ? 'গেস্ট অবতার নির্বাচন করুন' : 'Select Guest Icon'}
              </label>
              <div className="flex flex-wrap gap-2 justify-center p-3 rounded-xl bg-[#101728] border border-slate-800">
                {GUEST_AVATARS.map((av) => (
                  <button
                    key={av}
                    type="button"
                    onClick={() => setSelectedAvatar(av)}
                    className={`w-9 h-9 rounded-lg flex items-center justify-center text-lg transition-transform cursor-pointer ${
                      selectedAvatar === av
                        ? 'bg-violet-600/40 border border-violet-400 scale-110 shadow-sm'
                        : 'bg-slate-900/60 border border-slate-800 hover:bg-slate-800/60'
                    }`}
                  >
                    {av}
                  </button>
                ))}
              </div>
            </div>

            {/* Nickname Input & Randomize */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                {language === 'bn' ? 'নিকনেম (নাম)' : 'Nickname'}
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={nickname}
                  onChange={(e) => {
                    setNicknameState(e.target.value);
                    setGuestError(null);
                  }}
                  maxLength={24}
                  placeholder="e.g. Dhaka_Rider"
                  className="flex-1 bg-[#101728] border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-violet-500"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={handleRandomize}
                  className="shrink-0"
                  title="Randomize nickname"
                >
                  <Shuffle className="w-4 h-4 mr-1 text-cyan-400" />
                  <span>Random</span>
                </Button>
              </div>
            </div>

            {/* Gender Selector */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  {language === 'bn' ? 'লিঙ্গ' : 'Gender'}
                </label>
                <select
                  value={gender}
                  onChange={(e) => {
                    setGender(e.target.value);
                    setGuestError(null);
                  }}
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3 py-2.5 text-xs text-white focus:outline-none focus:border-violet-500"
                >
                  <option value="" disabled>Select Gender</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                  <option value="other">Other / Non-binary</option>
                  <option value="couple">Couple</option>
                  <option value="prefer_not_to_say">Prefer not to say</option>
                </select>
              </div>

              {/* Age Input */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                  {language === 'bn' ? 'বয়স' : 'Age (Years)'}
                </label>
                <input
                  type="number"
                  required
                  min={13}
                  max={110}
                  value={age}
                  onChange={(e) => setAge(e.target.value)}
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-violet-500"
                />
              </div>
            </div>

            {/* Adult Confirmation Checkbox (Always required for ChatLustora 18+ adult community) */}
            <div className="p-3.5 rounded-xl border border-rose-950 bg-rose-950/20 space-y-2">
              <div className="flex items-center gap-1.5 text-rose-300 text-xs font-semibold">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>18+ Age Eligibility Requirement</span>
              </div>
              <p className="text-[11px] text-slate-300 leading-relaxed">
                Self-reported age is required. You must be 18 or older to join ChatLustora adult community and chatrooms. Minors are strictly prohibited.
              </p>
              <label className="flex items-start gap-2.5 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={adultConfirmed}
                  onChange={(e) => {
                    setAdultConfirmed(e.target.checked);
                    setGuestError(null);
                  }}
                  className="w-4 h-4 mt-0.5 rounded border-slate-700 bg-slate-900 text-rose-600 focus:ring-rose-500"
                />
                <span className="text-xs text-slate-200">
                  I confirm under penalty of platform ban that I am 18 years of age or older.
                </span>
              </label>
            </div>

            {/* Safety Pledge */}
            <div className="p-3.5 rounded-xl border border-slate-800 bg-[#101728]/80 space-y-1.5">
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={safetyPledge}
                  onChange={(e) => setSafetyPledge(e.target.checked)}
                  className="w-4 h-4 mt-0.5 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500"
                />
                <span className="text-xs text-slate-300 leading-relaxed">
                  I agree to community safety guidelines, respectful conduct, and zero harassment rules.
                </span>
              </label>
            </div>

            {guestError && (
              <div className="p-3 rounded-lg bg-rose-950/40 border border-rose-900 text-xs text-rose-300">
                {guestError}
              </div>
            )}

            <Button type="submit" variant="primary" size="lg" fullWidth>
              <span>
                {targetRoom
                  ? `Join ${targetRoom.name.en}`
                  : targetRoomSlug
                  ? `Join ${targetRoomSlug}`
                  : 'Enter Chat Lounge'}
              </span>
              <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
          </form>
        )}

        {/* TAB 2 & 3: SIGN IN / REGISTER ACCOUNT */}
        {(activeTab === 'login' || activeTab === 'register') && (
          <form onSubmit={handleAccountSubmit} className="space-y-4">
            {activeTab === 'register' && (
              <>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1">
                    Permanent Nickname
                  </label>
                  <input
                    type="text"
                    required
                    value={accountNickname}
                    onChange={(e) => setAccountNickname(e.target.value)}
                    placeholder="e.g. Dhaka_Citizen"
                    className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3.5 py-2 text-xs text-white focus:outline-none focus:border-violet-500"
                  />
                </div>

                {/* Gender and Age for Registration */}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                      {language === 'bn' ? 'লিঙ্গ' : 'Gender'}
                    </label>
                    <select
                      value={gender}
                      onChange={(e) => {
                        setGender(e.target.value);
                        setAccountError(null);
                      }}
                      className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-violet-500"
                    >
                      <option value="" disabled>Select Gender</option>
                      <option value="male">Male</option>
                      <option value="female">Female</option>
                      <option value="other">Other / Non-binary</option>
                      <option value="couple">Couple</option>
                      <option value="prefer_not_to_say">Prefer not to say</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                      {language === 'bn' ? 'বয়স' : 'Age (Years)'}
                    </label>
                    <input
                      type="number"
                      required
                      min={18}
                      max={110}
                      value={age}
                      onChange={(e) => setAge(e.target.value)}
                      className="w-full bg-[#101728] border border-slate-800 rounded-lg px-3 py-2.5 text-xs text-white focus:outline-none focus:border-violet-500"
                    />
                  </div>
                </div>
              </>
            )}

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                  {activeTab === 'login'
                    ? (language === 'bn' ? 'ইমেইল বা ইউজারনেম' : 'Email Address or Username')
                    : (language === 'bn' ? 'ইমেইল অ্যাড্রেস' : 'Email Address')}
                </label>
                {activeTab === 'login' && (
                  <button
                    type="button"
                    onClick={() => {
                      setResetError(null);
                      setResetSuccess(false);
                      setResetModalOpen(true);
                    }}
                    className="text-[11px] text-cyan-400 hover:underline cursor-pointer"
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <div className="relative">
                <Mail className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type={activeTab === 'login' ? 'text' : 'email'}
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={
                    activeTab === 'login'
                      ? (language === 'bn' ? 'name@example.com অথবা ইউজারনেম' : 'name@example.com or username')
                      : 'name@example.com'
                  }
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg pl-9 pr-3 py-2 text-xs text-white focus:outline-none focus:border-violet-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type="password"
                  required
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg pl-9 pr-3 py-2 text-xs text-white focus:outline-none focus:border-violet-500"
                />
              </div>
            </div>

            {/* Adult Confirmation Checkbox (Always required for ChatLustora 18+ adult community / Registration) */}
            {(activeTab === 'register' || (Boolean(targetRoomSlug) && effectiveTargetIs18Plus)) && (
              <div className="p-3.5 rounded-xl border border-rose-950 bg-rose-950/20 space-y-2">
                <div className="flex items-center gap-1.5 text-rose-300 text-xs font-semibold">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>18+ Age Eligibility Requirement</span>
                </div>
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  Self-reported age is required. You must be 18 or older to join ChatLustora adult community and chatrooms. Minors are strictly prohibited.
                </p>
                <label className="flex items-start gap-2.5 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={adultConfirmed}
                    onChange={(e) => {
                      setAdultConfirmed(e.target.checked);
                      setAccountError(null);
                    }}
                    className="w-4 h-4 mt-0.5 rounded border-slate-700 bg-slate-900 text-rose-600 focus:ring-rose-500"
                  />
                  <span className="text-xs text-slate-200">
                    I confirm under penalty of platform ban that I am 18 years of age or older.
                  </span>
                </label>
              </div>
            )}

            {/* Safety Pledge for Registration */}
            {activeTab === 'register' && (
              <div className="p-3.5 rounded-xl border border-slate-800 bg-[#101728]/80 space-y-1.5">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={safetyPledge}
                    onChange={(e) => {
                      setSafetyPledge(e.target.checked);
                      setAccountError(null);
                    }}
                    className="w-4 h-4 mt-0.5 rounded border-slate-700 bg-slate-900 text-violet-600 focus:ring-violet-500"
                  />
                  <span className="text-xs text-slate-300 leading-relaxed">
                    I agree to community safety guidelines, respectful conduct, and zero harassment rules.
                  </span>
                </label>
              </div>
            )}

            {accountNotice && (
              <div className="p-3.5 rounded-lg bg-emerald-950/50 border border-emerald-800 text-xs text-emerald-200">
                {accountNotice}
              </div>
            )}

            {accountError && (
              <div className="p-3 rounded-lg bg-rose-950/40 border border-rose-900 text-xs text-rose-300">
                {accountError}
              </div>
            )}

            <Button type="submit" variant="primary" size="lg" fullWidth disabled={loading}>
              <span>{loading ? 'Processing...' : activeTab === 'login' ? 'Sign In' : 'Create Account'}</span>
              <ArrowRight className="w-4 h-4 ml-2" />
            </Button>

            {/* Social login placeholders for Phase 2 */}
            <div className="pt-2 border-t border-slate-800/80 space-y-2">
              <div className="text-center text-[10px] text-slate-500 uppercase tracking-wider">
                Supabase OAuth Providers
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled
                  className="p-2 rounded-lg border border-slate-800 bg-[#101729] text-slate-500 text-xs flex items-center justify-center gap-1.5 opacity-60 cursor-not-allowed"
                  title="Phase 2 Supabase Google OAuth"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>Google</span>
                </button>
                <button
                  type="button"
                  disabled
                  className="p-2 rounded-lg border border-slate-800 bg-[#101729] text-slate-500 text-xs flex items-center justify-center gap-1.5 opacity-60 cursor-not-allowed"
                  title="Phase 2 Supabase GitHub OAuth"
                >
                  <Github className="w-3.5 h-3.5" />
                  <span>GitHub</span>
                </button>
              </div>
            </div>
          </form>
        )}

      </div>

      {/* Password Reset Modal */}
      {resetModalOpen && (
        <Modal
          isOpen={resetModalOpen}
          onClose={closeResetModal}
          title="Password Recovery"
          subtitle="Send password reset link via Supabase Auth"
        >
          {resetSuccess ? (
            <div className="p-6 text-center space-y-2">
              <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
              <h3 className="font-bold text-white text-sm">Recovery Link Dispatched</h3>
              <p className="text-xs text-slate-400">
                If an account exists for {resetEmail.trim()}, a password reset link has been sent to your inbox.
              </p>
            </div>
          ) : (
            <form onSubmit={handlePasswordResetSubmit} className="space-y-4">
              <p className="text-xs text-slate-300">
                Enter your registered account email to receive a secure recovery link.
              </p>
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  disabled={resetLoading}
                  value={resetEmail}
                  onChange={(e) => {
                    setResetEmail(e.target.value);
                    setResetError(null);
                  }}
                  placeholder="name@example.com"
                  className="w-full bg-[#101728] border border-slate-800 rounded-lg p-2.5 text-xs text-white focus:outline-none focus:border-cyan-500 disabled:opacity-60"
                />
              </div>

              {resetError && <div className="text-xs text-rose-400">{resetError}</div>}

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="secondary" size="sm" onClick={closeResetModal} disabled={resetLoading}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" disabled={resetLoading}>
                  {resetLoading ? 'Sending...' : 'Send Recovery Link'}
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </div>
  );
};
