import { AppLanguage, CallMediaKind, CallOutcome, UserProfile } from '../types';

export interface CallingPreferencesState {
  audioCallEnabled: boolean;
  videoCallEnabled: boolean;
}

export type CallingGateErrorCode =
  | 'AUTH_REQUIRED'
  | 'GUEST_VIDEO_CALL_FORBIDDEN'
  | 'GUEST_PARTNER_VIDEO_FORBIDDEN'
  | 'CALLER_AUDIO_CALL_DISABLED'
  | 'CALLER_VIDEO_CALL_DISABLED'
  | 'CALLEE_AUDIO_CALL_DISABLED'
  | 'CALLEE_VIDEO_CALL_DISABLED';

export interface CallGateResult {
  allowed: boolean;
  code?: CallingGateErrorCode;
  requiresRegistration?: boolean;
  error?: string;
}

export function getDefaultCallPreferences(): CallingPreferencesState {
  return {
    audioCallEnabled: true,
    videoCallEnabled: true,
  };
}

export function getEffectiveCallingPreferences(
  user?: Pick<UserProfile, 'isGuest' | 'audioCallEnabled' | 'videoCallEnabled'> | null
): CallingPreferencesState {
  if (!user) {
    return getDefaultCallPreferences();
  }
  return {
    audioCallEnabled: user.audioCallEnabled !== false,
    videoCallEnabled: user.isGuest ? false : user.videoCallEnabled === true,
  };
}

export function getGuestVideoRegistrationMessage(language: AppLanguage = 'en'): string {
  if (language === 'bn') {
    return 'গেস্ট হিসেবে শুধুমাত্র অডিও কল করা যায়। ভিডিও কল বা ক্যামেরা ব্যবহার করতে অনুগ্রহ করে একটি ফ্রি অ্যাকাউন্ট তৈরি করুন।';
  }
  return 'Video calling and camera features are available for registered members only. Create a free account to unlock video calls (audio calls remain available for guests).';
}

export function getGuestPartnerVideoMessage(language: AppLanguage = 'en'): string {
  if (language === 'bn') {
    return 'গেস্ট ব্যবহারকারীরা শুধুমাত্র অডিও কল গ্রহণ করতে পারেন। অনুগ্রহ করে এই অংশগ্রহণকারীর সাথে অডিও কল করুন।';
  }
  return 'Guest participants only support audio calls. Please place an audio call instead.';
}

export function formatCallOutcomeMessage(
  outcome: CallOutcome | string,
  displayName: string = 'User',
  language: AppLanguage = 'en'
): string {
  const cleanName = displayName?.trim() || (language === 'bn' ? 'ব্যবহারকারী' : 'User');
  switch (outcome) {
    case 'declined':
    case 'busy':
      return language === 'bn' ? `${cleanName} এখন ব্যস্ত আছেন।` : `${cleanName} is busy now.`;
    case 'connected_elsewhere':
      return language === 'bn'
        ? `${cleanName} অন্য একটি কলে যুক্ত আছেন।`
        : `${cleanName} is connected to another call.`;
    case 'no_answer':
      return language === 'bn' ? 'কেউ কলটি রিসিভ করেননি।' : 'No answer';
    case 'cancelled':
      return language === 'bn' ? 'কল বাতিল করা হয়েছে' : 'Call cancelled';
    case 'failed':
      return language === 'bn' ? 'সংযোগ ব্যর্থ হয়েছে' : 'Connection failed';
    case 'accepted':
      return language === 'bn' ? 'কল গৃহীত হয়েছে' : 'Call accepted';
    default:
      return language === 'bn' ? 'কল সমাপ্ত হয়েছে' : 'Call ended';
  }
}

export function formatMissedCallForCalleeMessage(
  callerDisplayName: string = 'User',
  mediaKind: CallMediaKind = 'audio',
  language: AppLanguage = 'en'
): string {
  const cleanName = callerDisplayName?.trim() || (language === 'bn' ? 'ব্যবহারকারী' : 'User');
  if (language === 'bn') {
    return mediaKind === 'video'
      ? `${cleanName}-এর ভিডিও কলটি মিস করেছেন।`
      : `${cleanName}-এর অডিও কলটি মিস করেছেন।`;
  }
  return mediaKind === 'video'
    ? `Missed video call from ${cleanName}.`
    : `Missed audio call from ${cleanName}.`;
}

export function mapCallServerErrorMessage(
  code?: string,
  fallbackError?: string,
  language: AppLanguage = 'en',
  partnerDisplayName: string = 'User'
): string {
  const cleanName = partnerDisplayName?.trim() || (language === 'bn' ? 'ব্যবহারকারী' : 'User');
  switch (code) {
    case 'connected_elsewhere':
    case 'CALLEE_CONNECTED_ELSEWHERE':
      return language === 'bn'
        ? `${cleanName} অন্য একটি কলে যুক্ত আছেন।`
        : `${cleanName} is connected to another call.`;
    case 'declined':
    case 'busy':
    case 'CALLEE_BUSY':
      return language === 'bn' ? `${cleanName} এখন ব্যস্ত আছেন।` : `${cleanName} is busy now.`;
    case 'INITIATOR_BUSY':
      return language === 'bn' ? 'আপনি ইতিমধ্যে একটি সক্রিয় কলে রয়েছেন।' : 'You are already in an active or pending call.';
    case 'cancelled':
      return language === 'bn' ? 'কল বাতিল করা হয়েছে' : 'Call cancelled';
    case 'no_answer':
      return language === 'bn' ? 'কেউ কলটি রিসিভ করেননি।' : 'No answer';
    case 'failed':
      return language === 'bn' ? 'সংযোগ ব্যর্থ হয়েছে' : 'Connection failed';
    case 'GUEST_VIDEO_CALL_FORBIDDEN':
      return getGuestVideoRegistrationMessage(language);
    case 'GUEST_PARTNER_VIDEO_FORBIDDEN':
      return getGuestPartnerVideoMessage(language);
    case 'CALLER_AUDIO_CALL_DISABLED':
      return language === 'bn'
        ? 'আপনার সেটিংসে অডিও কলিং বন্ধ করা আছে। ড্যাশবোর্ড থেকে অডিও কল চালু করুন।'
        : 'Audio calling is disabled in your Calling Preferences. Enable it in your Dashboard first.';
    case 'CALLER_VIDEO_CALL_DISABLED':
      return language === 'bn'
        ? 'আপনার সেটিংসে ভিডিও কলিং বন্ধ করা আছে। ড্যাশবোর্ড থেকে ভিডিও কল চালু করুন।'
        : 'Video calling is disabled in your Calling Preferences. Enable it in your Dashboard first.';
    case 'CALLEE_AUDIO_CALL_DISABLED':
      return language === 'bn'
        ? 'এই সদস্য তাঁর প্রোফাইলে অডিও কলিং বন্ধ করে রেখেছেন।'
        : 'This member has disabled incoming audio calls in their calling preferences.';
    case 'CALLEE_VIDEO_CALL_DISABLED':
      return language === 'bn'
        ? 'এই সদস্য তাঁর প্রোফাইলে ভিডিও কলিং বন্ধ করে রেখেছেন।'
        : 'This member has disabled incoming video calls in their calling preferences.';
    default:
      return fallbackError || (language === 'bn' ? 'কল শুরু করা যায়নি।' : 'Unable to start call.');
  }
}

export function evaluateOutgoingCallGate(params: {
  currentUser: Pick<UserProfile, 'id' | 'isGuest' | 'audioCallEnabled' | 'videoCallEnabled'> | null | undefined;
  hasActiveSession: boolean;
  mediaKind: CallMediaKind;
  partnerIsGuest?: boolean;
  partnerAudioCallEnabled?: boolean;
  partnerVideoCallEnabled?: boolean;
  language?: AppLanguage;
}): CallGateResult {
  const {
    currentUser,
    hasActiveSession,
    mediaKind,
    partnerIsGuest,
    partnerAudioCallEnabled,
    partnerVideoCallEnabled,
    language = 'en',
  } = params;

  if (!hasActiveSession || !currentUser?.id) {
    return {
      allowed: false,
      code: 'AUTH_REQUIRED',
      error:
        language === 'bn'
          ? 'কল শুরু করতে অনুগ্রহ করে আগে গেস্ট হিসেবে প্রবেশ করুন বা সাইন ইন করুন।'
          : 'Please sign in or enter as a guest to place calls.',
    };
  }

  if (currentUser.isGuest && mediaKind === 'video') {
    return {
      allowed: false,
      code: 'GUEST_VIDEO_CALL_FORBIDDEN',
      requiresRegistration: true,
      error: getGuestVideoRegistrationMessage(language),
    };
  }

  if (partnerIsGuest === true && mediaKind === 'video') {
    return {
      allowed: false,
      code: 'GUEST_PARTNER_VIDEO_FORBIDDEN',
      error: getGuestPartnerVideoMessage(language),
    };
  }

  const prefs = getEffectiveCallingPreferences(currentUser);
  if (!currentUser.isGuest) {
    if (mediaKind === 'audio' && !prefs.audioCallEnabled) {
      return {
        allowed: false,
        code: 'CALLER_AUDIO_CALL_DISABLED',
        error: mapCallServerErrorMessage('CALLER_AUDIO_CALL_DISABLED', undefined, language),
      };
    }
    if (mediaKind === 'video' && !prefs.videoCallEnabled) {
      return {
        allowed: false,
        code: 'CALLER_VIDEO_CALL_DISABLED',
        error: mapCallServerErrorMessage('CALLER_VIDEO_CALL_DISABLED', undefined, language),
      };
    }
  }

  if (partnerIsGuest === false) {
    if (mediaKind === 'audio' && partnerAudioCallEnabled === false) {
      return {
        allowed: false,
        code: 'CALLEE_AUDIO_CALL_DISABLED',
        error: mapCallServerErrorMessage('CALLEE_AUDIO_CALL_DISABLED', undefined, language),
      };
    }
    if (mediaKind === 'video' && partnerVideoCallEnabled === false) {
      return {
        allowed: false,
        code: 'CALLEE_VIDEO_CALL_DISABLED',
        error: mapCallServerErrorMessage('CALLEE_VIDEO_CALL_DISABLED', undefined, language),
      };
    }
  }

  return { allowed: true };
}

export function evaluateIncomingCallAcceptGate(params: {
  currentUser: Pick<UserProfile, 'id' | 'isGuest' | 'audioCallEnabled' | 'videoCallEnabled'> | null | undefined;
  hasActiveSession: boolean;
  mediaKind: CallMediaKind;
  initiatorIsGuest?: boolean;
  language?: AppLanguage;
}): CallGateResult {
  const { currentUser, hasActiveSession, mediaKind, initiatorIsGuest, language = 'en' } = params;

  if (!hasActiveSession || !currentUser?.id) {
    return {
      allowed: false,
      code: 'AUTH_REQUIRED',
      error:
        language === 'bn'
          ? 'কল রিসিভ করতে অনুগ্রহ করে সাইন ইন বা গেস্ট সেশন সক্রিয় করুন।'
          : 'Active session required to accept calls.',
    };
  }

  if (currentUser.isGuest && mediaKind === 'video') {
    return {
      allowed: false,
      code: 'GUEST_VIDEO_CALL_FORBIDDEN',
      requiresRegistration: true,
      error: getGuestVideoRegistrationMessage(language),
    };
  }

  if (initiatorIsGuest === true && mediaKind === 'video') {
    return {
      allowed: false,
      code: 'GUEST_PARTNER_VIDEO_FORBIDDEN',
      error: getGuestPartnerVideoMessage(language),
    };
  }

  if (!currentUser.isGuest) {
    const prefs = getEffectiveCallingPreferences(currentUser);
    if (mediaKind === 'audio' && !prefs.audioCallEnabled) {
      return {
        allowed: false,
        code: 'CALLEE_AUDIO_CALL_DISABLED',
        error:
          language === 'bn'
            ? 'আপনার সেটিংসে অডিও কল বন্ধ রয়েছে। আগে ড্যাশবোর্ড থেকে চালু করুন।'
            : 'Audio calling is turned off in your Calling Preferences. Enable it in Dashboard to answer audio calls.',
      };
    }
    if (mediaKind === 'video' && !prefs.videoCallEnabled) {
      return {
        allowed: false,
        code: 'CALLEE_VIDEO_CALL_DISABLED',
        error:
          language === 'bn'
            ? 'আপনার সেটিংসে ভিডিও কল বন্ধ রয়েছে। আগে ড্যাশবোর্ড থেকে চালু করুন।'
            : 'Video calling is turned off in your Calling Preferences. Enable it in Dashboard to answer video calls.',
      };
    }
  }

  return { allowed: true };
}
