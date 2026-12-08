import { AppLanguage, CallMediaKind, CallOutcome, CallSessionStatus, UserProfile } from '../types';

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
    case 'CALL_REGISTRY_SCHEMA_MISSING':
      return language === 'bn'
        ? 'কলিং ডেটাবেস টেবিল এখনও কনফিগার করা হয়নি। অনুগ্রহ করে অ্যাডমিনের সাথে যোগাযোগ করুন।'
        : 'Calling service database tables are missing or not provisioned yet.';
    case 'CALL_REGISTRY_SCHEMA_CACHE_ERROR':
      return language === 'bn'
        ? 'কল ডেটাবেসের স্কিমা ক্যাশ সাময়িকভাবে সিঙ্কে নেই। কিছুক্ষণ পরে আবার চেষ্টা করুন।'
        : 'Calling database schema cache needs to be refreshed. Please try again in a moment.';
    case 'CALL_REGISTRY_COLUMN_MISMATCH':
      return language === 'bn'
        ? 'কলিং ডেটাবেসের কলাম কনফিগারেশনে অসামঞ্জস্য রয়েছে।'
        : 'Calling database schema mismatch detected. Please contact support.';
    case 'CALL_REGISTRY_PERMISSION_DENIED':
      return language === 'bn'
        ? 'কল সেবায় ডেটাবেস অনুমতিজনিত ত্রুটি দেখা দিয়েছে।'
        : 'Calling service permission check failed. Please sign in again or contact support.';
    case 'CALL_PARTICIPANT_INTEGRITY_ERROR':
      return language === 'bn'
        ? 'কলের অংশগ্রহণকারীর প্রোফাইল তথ্য ডেটাবেসে যাচাই করা যায়নি।'
        : 'Call participant record could not be verified in the database.';
    case 'INVALID_CALL_STATE':
      return (
        fallbackError ||
        (language === 'bn'
          ? 'কলটি আর রিং হচ্ছে না বা ইতিমধ্যে পরিবর্তিত হয়েছে।'
          : 'This call is no longer in a ringable state.')
      );
    case 'CALL_ALREADY_TERMINAL':
      return language === 'bn' ? 'এই কলটি ইতিমধ্যে শেষ হয়েছে।' : 'This call has already ended.';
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

export const SEEN_MISSED_STORAGE_PREFIX = 'chatlustora_seen_missed_calls_';

export interface MinimalStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function resolveStorage(storage?: MinimalStorageLike | null): MinimalStorageLike | null {
  if (storage) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readSeenMissedCalls(
  userId: string,
  storage?: MinimalStorageLike | null
): string[] {
  if (!userId) return [];
  try {
    const store = resolveStorage(storage);
    if (!store) return [];
    const raw = store.getItem(`${SEEN_MISSED_STORAGE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function hasSeenMissedCall(
  userId: string,
  callId: string,
  storage?: MinimalStorageLike | null
): boolean {
  if (!userId || !callId) return false;
  return readSeenMissedCalls(userId, storage).includes(callId);
}

export function markMissedCallSeen(
  userId: string,
  callId: string,
  storage?: MinimalStorageLike | null
): void {
  if (!userId || !callId) return;
  try {
    const store = resolveStorage(storage);
    if (!store) return;
    const prev = readSeenMissedCalls(userId, store);
    if (prev.includes(callId)) return;
    const next = [...prev.slice(-49), callId];
    store.setItem(`${SEEN_MISSED_STORAGE_PREFIX}${userId}`, JSON.stringify(next));
  } catch {
    // Non-fatal storage error
  }
}

export interface MissedCallNoticeEntry {
  callId: string;
  initiatorNickname: string;
  mediaKind: CallMediaKind;
  message: string;
}

export interface GenericCallNoticeEntry {
  callId: string;
  message: string;
  requiresRegistration?: boolean;
}

export interface MissedCallNotificationState {
  activeNotice: MissedCallNoticeEntry | null;
  suspendedActiveNotice?: MissedCallNoticeEntry | null;
  pendingQueue: Array<{
    callId: string;
    calleeId: string;
    initiatorNickname: string;
    mediaKind: CallMediaKind;
  }>;
  surfacedCallIds: Set<string>;
  genericNoticeQueue?: GenericCallNoticeEntry[];
  handledGenericCallIds?: Set<string>;
}

export function createMissedCallNotificationState(): MissedCallNotificationState {
  return {
    activeNotice: null,
    suspendedActiveNotice: null,
    pendingQueue: [],
    surfacedCallIds: new Set<string>(),
    genericNoticeQueue: [],
    handledGenericCallIds: new Set<string>(),
  };
}

function toQueueItem(
  call: {
    callId?: string;
    callee?: { id?: string };
    initiator?: { nickname?: string };
    mediaKind?: CallMediaKind;
  },
  userId: string
): {
  callId: string;
  calleeId: string;
  initiatorNickname: string;
  mediaKind: CallMediaKind;
} | null {
  const callId = typeof call?.callId === 'string' ? call.callId.trim() : '';
  if (!callId || call?.callee?.id !== userId) return null;
  return {
    callId,
    calleeId: userId,
    initiatorNickname: call.initiator?.nickname || 'User',
    mediaKind: call.mediaKind === 'video' ? 'video' : 'audio',
  };
}

/**
 * Integrates one or more missed calls (from hydration API or realtime SSE) into the
 * sequential notification queue without marking queued calls as seen prematurely.
 * Only the single call immediately surfaced into `activeNotice` is marked seen.
 */
export function ingestMissedCallsForUser(params: {
  state: MissedCallNotificationState;
  calls: Array<{
    callId?: string;
    callee?: { id?: string };
    initiator?: { nickname?: string };
    mediaKind?: CallMediaKind;
  }>;
  userId: string;
  language: AppLanguage;
  hasOtherActiveNotice?: boolean;
  storage?: MinimalStorageLike | null;
}): MissedCallNotificationState {
  const { state, calls, userId, language, hasOtherActiveNotice = false, storage } = params;
  if (!userId || !Array.isArray(calls) || calls.length === 0) {
    return state;
  }

  const nextQueuedIds = new Set(state.pendingQueue.map((item) => item.callId));
  const nextQueue = [...state.pendingQueue];

  for (const rawCall of calls) {
    const item = toQueueItem(rawCall, userId);
    if (!item) continue;
    if (state.surfacedCallIds.has(item.callId)) continue;
    if (state.activeNotice?.callId === item.callId) continue;
    if (state.suspendedActiveNotice?.callId === item.callId) continue;
    if (nextQueuedIds.has(item.callId)) continue;
    if (hasSeenMissedCall(userId, item.callId, storage)) continue;
    nextQueuedIds.add(item.callId);
    nextQueue.push(item);
  }

  if (state.activeNotice || hasOtherActiveNotice) {
    return {
      ...state,
      pendingQueue: nextQueue,
    };
  }

  return advanceNextMissedCallNotice({
    state: {
      ...state,
      pendingQueue: nextQueue,
    },
    userId,
    language,
    storage,
  });
}

/**
 * Pops and marks seen ONLY the next single unseen missed call when surfacing it.
 */
export function advanceNextMissedCallNotice(params: {
  state: MissedCallNotificationState;
  userId: string;
  language: AppLanguage;
  storage?: MinimalStorageLike | null;
}): MissedCallNotificationState {
  const { state, userId, language, storage } = params;
  const remaining = [...state.pendingQueue];

  while (remaining.length > 0) {
    const candidate = remaining.shift()!;
    if (
      state.surfacedCallIds.has(candidate.callId) ||
      hasSeenMissedCall(userId, candidate.callId, storage)
    ) {
      continue;
    }
    const nextSurfaced = new Set(state.surfacedCallIds);
    nextSurfaced.add(candidate.callId);
    markMissedCallSeen(userId, candidate.callId, storage);

    return {
      ...state,
      activeNotice: {
        callId: candidate.callId,
        initiatorNickname: candidate.initiatorNickname,
        mediaKind: candidate.mediaKind,
        message: formatMissedCallForCalleeMessage(
          candidate.initiatorNickname,
          candidate.mediaKind,
          language
        ),
      },
      pendingQueue: remaining,
      surfacedCallIds: nextSurfaced,
    };
  }

  return {
    ...state,
    activeNotice: null,
    pendingQueue: [],
  };
}

export interface CallNoticePayload {
  message: string;
  requiresRegistration?: boolean;
  missedCallId?: string;
  genericCallId?: string;
}

/**
 * Dismisses the active notice cleanly:
 * - When dismissing an active missed-call notice, immediately surfaces the next pending
 *   missed call if any; once no missed calls remain, surfaces the next queued generic
 *   terminal notice (if any), otherwise clears the notice.
 * - Does not block advancement when a terminal call object or WebRTC call modal is open.
 * - When dismissing a queued generic notice, advances any remaining queued generic
 *   notices without touching `pendingQueue`.
 * - Leaves `pendingQueue` intact (and unseen) when dismissing unrelated warnings.
 */
export function dismissCallNoticeWithQueue(params: {
  currentNotice: CallNoticePayload | null;
  state: MissedCallNotificationState;
  userId?: string | null;
  language: AppLanguage;
  storage?: MinimalStorageLike | null;
}): {
  nextNotice: CallNoticePayload | null;
  nextState: MissedCallNotificationState;
  advancedQueue: boolean;
} {
  const { currentNotice, state, userId, language, storage } = params;
  const currentGenericQueue = Array.isArray(state.genericNoticeQueue)
    ? state.genericNoticeQueue
    : [];

  const isQueueActiveNotice = Boolean(
    userId &&
      state.activeNotice &&
      currentNotice?.missedCallId &&
      currentNotice.missedCallId === state.activeNotice.callId
  );

  if (!isQueueActiveNotice) {
    if (state.suspendedActiveNotice) {
      const restoredNotice: MissedCallNoticeEntry = {
        ...state.suspendedActiveNotice,
        message: formatMissedCallForCalleeMessage(
          state.suspendedActiveNotice.initiatorNickname,
          state.suspendedActiveNotice.mediaKind,
          language
        ),
      };
      return {
        nextNotice: {
          message: restoredNotice.message,
          missedCallId: restoredNotice.callId,
        },
        nextState: {
          ...state,
          activeNotice: restoredNotice,
          suspendedActiveNotice: null,
        },
        advancedQueue: false,
      };
    }

    if (currentNotice?.genericCallId) {
      const baseState: MissedCallNotificationState = state.activeNotice
        ? { ...state, activeNotice: null }
        : state;

      if (userId && baseState.pendingQueue.length > 0) {
        const advancedState = advanceNextMissedCallNotice({
          state: baseState,
          userId,
          language,
          storage,
        });
        if (advancedState.activeNotice) {
          return {
            nextNotice: {
              message: advancedState.activeNotice.message,
              missedCallId: advancedState.activeNotice.callId,
            },
            nextState: advancedState,
            advancedQueue: true,
          };
        }
      }

      if (currentGenericQueue.length > 0) {
        const [nextGeneric, ...remainingGeneric] = currentGenericQueue;
        return {
          nextNotice: {
            message: nextGeneric.message,
            requiresRegistration: nextGeneric.requiresRegistration,
            genericCallId: nextGeneric.callId,
          },
          nextState: {
            ...baseState,
            genericNoticeQueue: remainingGeneric,
          },
          advancedQueue: false,
        };
      }
    }

    return {
      nextNotice: null,
      nextState: state.activeNotice ? { ...state, activeNotice: null } : state,
      advancedQueue: false,
    };
  }

  const clearedState: MissedCallNotificationState = {
    ...state,
    activeNotice: null,
  };

  if (userId && clearedState.pendingQueue.length > 0) {
    const advancedState = advanceNextMissedCallNotice({
      state: clearedState,
      userId,
      language,
      storage,
    });
    if (advancedState.activeNotice) {
      return {
        nextNotice: {
          message: advancedState.activeNotice.message,
          missedCallId: advancedState.activeNotice.callId,
        },
        nextState: advancedState,
        advancedQueue: true,
      };
    }
    if (currentGenericQueue.length > 0) {
      const [nextGeneric, ...remainingGeneric] = currentGenericQueue;
      return {
        nextNotice: {
          message: nextGeneric.message,
          requiresRegistration: nextGeneric.requiresRegistration,
          genericCallId: nextGeneric.callId,
        },
        nextState: {
          ...advancedState,
          genericNoticeQueue: remainingGeneric,
        },
        advancedQueue: false,
      };
    }
    return {
      nextNotice: null,
      nextState: advancedState,
      advancedQueue: false,
    };
  }

  if (currentGenericQueue.length > 0) {
    const [nextGeneric, ...remainingGeneric] = currentGenericQueue;
    return {
      nextNotice: {
        message: nextGeneric.message,
        requiresRegistration: nextGeneric.requiresRegistration,
        genericCallId: nextGeneric.callId,
      },
      nextState: {
        ...clearedState,
        genericNoticeQueue: remainingGeneric,
      },
      advancedQueue: false,
    };
  }

  return {
    nextNotice: null,
    nextState: clearedState,
    advancedQueue: false,
  };
}

/**
 * Resolves terminal call status updates cleanly:
 * - Callee-side `no_answer` routes into the unified sequential missed-call queue without
 *   overwriting an already surfaced notice or prematurely marking queued calls seen.
 * - Caller-side `no_answer` and non-missed terminal outcomes (`declined`, `busy`,
 *   `connected_elsewhere`, `cancelled`, `failed`, `ended`) NEVER overwrite an active
 *   missed-call notice: they queue safely in `genericNoticeQueue` (deduplicated by
 *   `callId`) and display only after pending missed calls are dismissed.
 */
export function resolveTerminalCallStatusNotice(params: {
  call: {
    callId: string;
    conversationId?: string;
    initiator: { id: string; nickname: string; avatar?: string };
    callee: { id: string; nickname: string; avatar?: string };
    mediaKind: CallMediaKind;
    status: CallSessionStatus;
    outcome?: CallOutcome | string;
  };
  currentUserId: string;
  language: AppLanguage;
  missedState: MissedCallNotificationState;
  currentNotice: CallNoticePayload | null;
  storage?: MinimalStorageLike | null;
}): {
  deviceError: string;
  nextMissedState: MissedCallNotificationState;
  nextNotice: CallNoticePayload | undefined;
  enteredMissedQueue: boolean;
} {
  const { call, currentUserId, language, missedState, currentNotice, storage } = params;
  const partnerName =
    call.initiator.id === currentUserId ? call.callee.nickname : call.initiator.nickname;
  const outcome =
    call.outcome ||
    (call.status === 'rejected'
      ? 'declined'
      : call.status === 'missed'
      ? 'no_answer'
      : call.status === 'failed'
      ? 'failed'
      : 'ended');

  if (outcome === 'no_answer' && call.callee.id === currentUserId) {
    const deviceError = formatMissedCallForCalleeMessage(
      call.initiator.nickname,
      call.mediaKind,
      language
    );
    const prevActiveCallId = missedState.activeNotice?.callId;
    const nextMissedState = ingestMissedCallsForUser({
      state: missedState,
      calls: [call],
      userId: currentUserId,
      language,
      hasOtherActiveNotice: Boolean(currentNotice),
      storage,
    });
    const shouldSurfaceNow = Boolean(
      nextMissedState.activeNotice &&
        nextMissedState.activeNotice.callId !== prevActiveCallId &&
        !currentNotice
    );
    return {
      deviceError,
      nextMissedState,
      nextNotice:
        shouldSurfaceNow && nextMissedState.activeNotice
          ? {
              message: nextMissedState.activeNotice.message,
              missedCallId: nextMissedState.activeNotice.callId,
            }
          : undefined,
      enteredMissedQueue: true,
    };
  }

  const outcomeMsg = formatCallOutcomeMessage(outcome, partnerName, language);
  const cleanCallId = typeof call.callId === 'string' ? call.callId.trim() : '';
  const dedupeKey = cleanCallId || `outcome:${outcome}:${outcomeMsg}`;
  const prevHandledIds = missedState.handledGenericCallIds ?? new Set<string>();
  const prevGenericQueue = Array.isArray(missedState.genericNoticeQueue)
    ? missedState.genericNoticeQueue
    : [];

  if (prevHandledIds.has(dedupeKey)) {
    return {
      deviceError: outcomeMsg,
      nextMissedState: missedState,
      nextNotice: undefined,
      enteredMissedQueue: false,
    };
  }

  const nextHandledIds = new Set(prevHandledIds);
  nextHandledIds.add(dedupeKey);
  if (nextHandledIds.size > 200) {
    const oldest = nextHandledIds.values().next().value;
    if (oldest) nextHandledIds.delete(oldest);
  }

  const hasActiveMissedNotice = Boolean(
    missedState.activeNotice || missedState.suspendedActiveNotice || currentNotice?.missedCallId
  );

  if (hasActiveMissedNotice) {
    const alreadyQueued = prevGenericQueue.some((entry) => entry.callId === dedupeKey);
    const nextGenericQueue = alreadyQueued
      ? prevGenericQueue
      : [...prevGenericQueue, { callId: dedupeKey, message: outcomeMsg }];
    return {
      deviceError: outcomeMsg,
      nextMissedState: {
        ...missedState,
        genericNoticeQueue: nextGenericQueue,
        handledGenericCallIds: nextHandledIds,
      },
      nextNotice: undefined,
      enteredMissedQueue: false,
    };
  }

  return {
    deviceError: outcomeMsg,
    nextMissedState: {
      ...missedState,
      handledGenericCallIds: nextHandledIds,
    },
    nextNotice: {
      message: outcomeMsg,
      genericCallId: dedupeKey,
    },
    enteredMissedQueue: false,
  };
}


