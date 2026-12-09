import { AppLanguage, CallerTuneId, RingtoneId } from '../types';

export interface CallAudioPreset<T extends string> {
  id: T;
  label: {
    en: string;
    bn: string;
  };
  description: {
    en: string;
    bn: string;
  };
}

export const CALLER_TUNE_IDS = ['default', 'instagram_style', 'soft_pulse', 'warm_chime', 'gentle_marimba', 'off'] as const;
export const RINGTONE_IDS = ['default', 'crystal_bell', 'modern_ring', 'calm_chime', 'off'] as const;

export const CALLER_TUNE_OPTIONS: readonly CallAudioPreset<CallerTuneId>[] = [
  {
    id: 'default',
    label: { en: 'Classic Soft Ringback (Default)', bn: 'ক্ল্যাসিক রিংব্যাক (ডিফল্ট)' },
    description: {
      en: 'Warm, gentle standard caller ringback tone.',
      bn: 'মৃদু ও পরিষ্কার স্ট্যান্ডার্ড কলার রিংব্যাক টোন।',
    },
  },
  {
    id: 'instagram_style',
    label: { en: 'Instagram Style', bn: 'ইনস্টাগ্রাম স্টাইল' },
    description: {
      en: 'Instagram style caller tune preset.',
      bn: 'ইনস্টাগ্রাম স্টাইল কলার টিউন প্রিসেট।',
    },
  },
  {
    id: 'soft_pulse',
    label: { en: 'Ambient Warm Pulse', bn: 'অ্যাম্বিয়েন্ট ওয়ার্ম পালস' },
    description: {
      en: 'Subtle low-key acoustic chord pulse while ringing.',
      bn: 'রিং হওয়ার সময় শান্ত অ্যাম্বিয়েন্ট সুর।',
    },
  },
  {
    id: 'warm_chime',
    label: { en: 'Warm Pentatonic Chime', bn: 'ওয়ার্ম পেন্টাটোনিক চাইম' },
    description: {
      en: 'Soft 3-note melodic waiting chime.',
      bn: 'মৃদু তিন-সুরের মেলোডিক ওয়েটিং চাইম।',
    },
  },
  {
    id: 'gentle_marimba',
    label: { en: 'Gentle Marimba', bn: 'জেন্টল মারিম্বা' },
    description: {
      en: 'Light wooden marimba cadence for outgoing calls.',
      bn: 'আউটগোয়িং কলের জন্য হালকা মারিম্বা সুর।',
    },
  },
  {
    id: 'off',
    label: { en: 'Off (Silent Ringback)', bn: 'বন্ধ (শব্দ ছাড়া)' },
    description: {
      en: 'Do not play a caller tune while outgoing calls ring.',
      bn: 'কল রিং হওয়ার সময় কোনো কলার টিউন বাজবে না।',
    },
  },
];

export const RINGTONE_OPTIONS: readonly CallAudioPreset<RingtoneId>[] = [
  {
    id: 'default',
    label: { en: 'Modern Call Ring (Default)', bn: 'মডার্ন কল রিং (ডিফল্ট)' },
    description: {
      en: 'Balanced two-tone incoming call ring.',
      bn: 'ইনকামিং কলের জন্য ভারসাম্যপূর্ণ ডুয়াল-টোন রিংটোন।',
    },
  },
  {
    id: 'crystal_bell',
    label: { en: 'Crystal Bell', bn: 'ক্রিস্টাল বেল' },
    description: {
      en: 'Clear, bright crystalline incoming bell chime.',
      bn: 'স্পষ্ট ও উজ্জ্বল ক্রিস্টাল বেল রিংটোন।',
    },
  },
  {
    id: 'modern_ring',
    label: { en: 'Soft Digital Trio', bn: 'সফট ডিজিটাল ট্রায়ো' },
    description: {
      en: 'Three-note crisp digital incoming melody.',
      bn: 'আধুনিক তিন-নোটের ডিজিটাল ইনকামিং সুর।',
    },
  },
  {
    id: 'calm_chime',
    label: { en: 'Calm Evening Chime', bn: 'কাম ইভনিং চাইম' },
    description: {
      en: 'Soft harmonic bell pattern for gentle alerts.',
      bn: 'কোমল ও শ্রুতিমধুর বেল অ্যালার্ট রিংটোন।',
    },
  },
  {
    id: 'off',
    label: { en: 'Off (Visual Alert Only)', bn: 'বন্ধ (শুধু ভিজ্যুয়াল অ্যালার্ট)' },
    description: {
      en: 'Silence ringtone while keeping incoming call popups active.',
      bn: 'ইনকামিং কল পপআপ চালু রেখে রিংটোন নীরব রাখুন।',
    },
  },
];

export function isValidCallerTuneId(value: unknown): value is CallerTuneId {
  return typeof value === 'string' && (CALLER_TUNE_IDS as readonly string[]).includes(value);
}

export function isValidRingtoneId(value: unknown): value is RingtoneId {
  return typeof value === 'string' && (RINGTONE_IDS as readonly string[]).includes(value);
}

export function normalizeCallerTune(value: unknown, fallback: CallerTuneId = 'default'): CallerTuneId {
  if (typeof value === 'string') {
    const trimmed = value.trim() as CallerTuneId;
    if ((CALLER_TUNE_IDS as readonly string[]).includes(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}

export function normalizeRingtone(value: unknown, fallback: RingtoneId = 'default'): RingtoneId {
  if (typeof value === 'string') {
    const trimmed = value.trim() as RingtoneId;
    if ((RINGTONE_IDS as readonly string[]).includes(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}

export function getCallerTuneLabel(tuneId: CallerTuneId, language: AppLanguage = 'en'): string {
  const found = CALLER_TUNE_OPTIONS.find((opt) => opt.id === tuneId) || CALLER_TUNE_OPTIONS[0];
  return found.label[language === 'bn' ? 'bn' : 'en'];
}

export function getRingtoneLabel(ringtoneId: RingtoneId, language: AppLanguage = 'en'): string {
  const found = RINGTONE_OPTIONS.find((opt) => opt.id === ringtoneId) || RINGTONE_OPTIONS[0];
  return found.label[language === 'bn' ? 'bn' : 'en'];
}

const AUDIO_PREF_KEY_PREFIX = 'vx_call_audio_prefs_';
const GUEST_AUDIO_PREF_KEY = 'vx_call_audio_prefs_guest_latest';

export interface StoredCallAudioPreferences {
  callerTune: CallerTuneId;
  ringtone: RingtoneId;
}

export interface AudioPrefStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultAudioStorage(): AudioPrefStorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access issues
  }
  return null;
}

export function loadStoredCallAudioPreferences(
  userId?: string | null,
  isGuest?: boolean,
  storage: AudioPrefStorageLike | null = getDefaultAudioStorage()
): StoredCallAudioPreferences {
  const defaults: StoredCallAudioPreferences = {
    callerTune: 'default',
    ringtone: 'default',
  };
  if (!storage) return defaults;

  const candidateKeys: string[] = [];
  if (userId && userId.trim()) {
    candidateKeys.push(`${AUDIO_PREF_KEY_PREFIX}${userId.trim()}`);
  }
  if (isGuest) {
    candidateKeys.push(GUEST_AUDIO_PREF_KEY);
  }

  for (const key of candidateKeys) {
    try {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          callerTune: normalizeCallerTune(parsed.callerTune, 'default'),
          ringtone: normalizeRingtone(parsed.ringtone, 'default'),
        };
      }
    } catch {
      // ignore corrupted entry
    }
  }

  return defaults;
}

export function saveStoredCallAudioPreferences(
  userId: string | null | undefined,
  prefs: Partial<StoredCallAudioPreferences>,
  isGuest: boolean = false,
  storage: AudioPrefStorageLike | null = getDefaultAudioStorage()
): StoredCallAudioPreferences {
  const existing = loadStoredCallAudioPreferences(userId, isGuest, storage);
  const next: StoredCallAudioPreferences = {
    callerTune:
      prefs.callerTune !== undefined ? normalizeCallerTune(prefs.callerTune, existing.callerTune) : existing.callerTune,
    ringtone:
      prefs.ringtone !== undefined ? normalizeRingtone(prefs.ringtone, existing.ringtone) : existing.ringtone,
  };

  if (!storage) return next;
  const serialized = JSON.stringify(next);
  try {
    if (userId && userId.trim()) {
      storage.setItem(`${AUDIO_PREF_KEY_PREFIX}${userId.trim()}`, serialized);
    }
    if (isGuest) {
      storage.setItem(GUEST_AUDIO_PREF_KEY, serialized);
    }
  } catch {
    // ignore quota errors
  }
  return next;
}

export function clearGuestStoredCallAudioPreferences(
  userId?: string | null,
  storage: AudioPrefStorageLike | null = getDefaultAudioStorage()
): void {
  if (!storage) return;
  try {
    if (userId && userId.trim()) {
      storage.removeItem(`${AUDIO_PREF_KEY_PREFIX}${userId.trim()}`);
    }
    storage.removeItem(GUEST_AUDIO_PREF_KEY);
  } catch {
    // ignore
  }
}

export type CallAudioPlaybackMode = 'idle' | 'caller_tune' | 'ringtone' | 'preview_caller_tune' | 'preview_ringtone';

interface NoteStep {
  freq: number;
  freq2?: number;
  startSec: number;
  durationSec: number;
  gain: number;
  type?: OscillatorType;
}

interface TunePattern {
  intervalMs: number;
  notes: NoteStep[];
}

function getCallerTunePattern(tuneId: Exclude<CallerTuneId, 'off'>): TunePattern {
  switch (tuneId) {
    case 'instagram_style':
      return {
        intervalMs: 2800,
        notes: [
          { freq: 523.25, freq2: 659.25, startSec: 0, durationSec: 0.45, gain: 0.06, type: 'sine' },
          { freq: 783.99, freq2: 1046.5, startSec: 0.5, durationSec: 0.55, gain: 0.065, type: 'sine' },
        ],
      };
    case 'soft_pulse':
      return {
        intervalMs: 2600,
        notes: [
          { freq: 329.63, startSec: 0, durationSec: 0.7, gain: 0.055, type: 'sine' },
          { freq: 440.0, startSec: 0.12, durationSec: 0.65, gain: 0.045, type: 'sine' },
        ],
      };
    case 'warm_chime':
      return {
        intervalMs: 2800,
        notes: [
          { freq: 523.25, startSec: 0, durationSec: 0.25, gain: 0.06, type: 'sine' },
          { freq: 659.25, startSec: 0.22, durationSec: 0.28, gain: 0.055, type: 'sine' },
          { freq: 783.99, startSec: 0.45, durationSec: 0.4, gain: 0.05, type: 'sine' },
        ],
      };
    case 'gentle_marimba':
      return {
        intervalMs: 2500,
        notes: [
          { freq: 349.23, startSec: 0, durationSec: 0.18, gain: 0.065, type: 'triangle' },
          { freq: 440.0, startSec: 0.18, durationSec: 0.18, gain: 0.06, type: 'triangle' },
          { freq: 523.25, startSec: 0.36, durationSec: 0.25, gain: 0.055, type: 'triangle' },
        ],
      };
    case 'default':
    default:
      return {
        intervalMs: 3200,
        notes: [
          { freq: 440.0, freq2: 480.0, startSec: 0, durationSec: 0.85, gain: 0.045, type: 'sine' },
        ],
      };
  }
}

function getRingtonePattern(ringtoneId: Exclude<RingtoneId, 'off'>): TunePattern {
  switch (ringtoneId) {
    case 'crystal_bell':
      return {
        intervalMs: 2400,
        notes: [
          { freq: 1046.5, startSec: 0, durationSec: 0.18, gain: 0.075, type: 'sine' },
          { freq: 783.99, startSec: 0.17, durationSec: 0.18, gain: 0.07, type: 'sine' },
          { freq: 1046.5, startSec: 0.36, durationSec: 0.3, gain: 0.08, type: 'sine' },
        ],
      };
    case 'modern_ring':
      return {
        intervalMs: 2300,
        notes: [
          { freq: 440.0, startSec: 0, durationSec: 0.15, gain: 0.075, type: 'triangle' },
          { freq: 554.37, startSec: 0.14, durationSec: 0.15, gain: 0.075, type: 'triangle' },
          { freq: 659.25, startSec: 0.28, durationSec: 0.26, gain: 0.08, type: 'triangle' },
          { freq: 880.0, startSec: 0.56, durationSec: 0.22, gain: 0.065, type: 'sine' },
        ],
      };
    case 'calm_chime':
      return {
        intervalMs: 2700,
        notes: [
          { freq: 587.33, startSec: 0, durationSec: 0.28, gain: 0.07, type: 'sine' },
          { freq: 739.99, startSec: 0.24, durationSec: 0.28, gain: 0.065, type: 'sine' },
          { freq: 880.0, startSec: 0.48, durationSec: 0.42, gain: 0.065, type: 'sine' },
        ],
      };
    case 'default':
    default:
      return {
        intervalMs: 2200,
        notes: [
          { freq: 587.33, freq2: 739.99, startSec: 0, durationSec: 0.32, gain: 0.075, type: 'sine' },
          { freq: 587.33, freq2: 739.99, startSec: 0.42, durationSec: 0.32, gain: 0.075, type: 'sine' },
        ],
      };
  }
}

export interface MinimalAudioNodeLike {
  stop?: (when?: number) => void;
  disconnect?: () => void;
}

export interface MinimalAudioContextLike {
  state: 'suspended' | 'running' | 'closed' | string;
  currentTime: number;
  destination: any;
  resume(): Promise<void>;
  close?(): Promise<void>;
  createOscillator(): any;
  createGain(): any;
}

export interface CallAudioControllerDeps {
  createAudioContext?: () => MinimalAudioContextLike | null;
  onAutoplayBlockedChange?: (blocked: boolean) => void;
  onStateChange?: (snapshot: CallAudioControllerSnapshot) => void;
}

export interface CallAudioControllerSnapshot {
  mode: CallAudioPlaybackMode;
  callId: string | null;
  tuneId: CallerTuneId | RingtoneId | null;
  autoplayBlocked: boolean;
  cycleCount: number;
}

export function createCallAudioController(deps: CallAudioControllerDeps = {}) {
  let audioCtx: MinimalAudioContextLike | null = null;
  let mode: CallAudioPlaybackMode = 'idle';
  let activeCallId: string | null = null;
  let activeTuneId: CallerTuneId | RingtoneId | null = null;
  let autoplayBlocked = false;
  let loopTimer: ReturnType<typeof setInterval> | null = null;
  let previewTimeout: ReturnType<typeof setTimeout> | null = null;
  let activeNodes: Set<MinimalAudioNodeLike> = new Set();
  let cycleCount = 0;
  let playbackGeneration = 0;
  let disposed = false;

  const getContextFactory = (): (() => MinimalAudioContextLike | null) => {
    if (deps.createAudioContext) return deps.createAudioContext;
    return () => {
      if (typeof window === 'undefined') return null;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      return new AudioCtx() as unknown as MinimalAudioContextLike;
    };
  };

  const notifyState = () => {
    deps.onStateChange?.({
      mode,
      callId: activeCallId,
      tuneId: activeTuneId,
      autoplayBlocked,
      cycleCount,
    });
  };

  const setAutoplayBlocked = (blocked: boolean) => {
    if (autoplayBlocked !== blocked) {
      autoplayBlocked = blocked;
      deps.onAutoplayBlockedChange?.(blocked);
      notifyState();
    }
  };

  const cleanupActiveNodes = () => {
    for (const node of activeNodes) {
      try {
        node.stop?.();
      } catch {
        // ignore already-stopped oscillator
      }
      try {
        node.disconnect?.();
      } catch {
        // ignore disconnect errors
      }
    }
    activeNodes.clear();
  };

  const clearTimers = () => {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    if (previewTimeout) {
      clearTimeout(previewTimeout);
      previewTimeout = null;
    }
  };

  const ensureAudioContext = async (): Promise<MinimalAudioContextLike | null> => {
    if (disposed) return null;
    if (!audioCtx || audioCtx.state === 'closed') {
      try {
        audioCtx = getContextFactory()();
      } catch {
        audioCtx = null;
      }
    }
    if (!audioCtx) return null;

    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
      } catch {
        if (cycleCount === 0) {
          setAutoplayBlocked(true);
        }
        return null;
      }
    }

    if (disposed || audioCtx.state === 'closed') {
      return null;
    }

    if (audioCtx.state === 'suspended') {
      if (cycleCount === 0) {
        setAutoplayBlocked(true);
      }
      return null;
    }

    setAutoplayBlocked(false);
    return audioCtx;
  };

  const schedulePatternOnce = async (
    pattern: TunePattern,
    expectedGeneration: number = playbackGeneration
  ): Promise<boolean> => {
    if (disposed || (mode as string) === 'idle' || expectedGeneration !== playbackGeneration) {
      return false;
    }
    const ctx = await ensureAudioContext();
    if (!ctx || disposed || (mode as string) === 'idle' || expectedGeneration !== playbackGeneration) {
      return false;
    }

    const now = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
    cycleCount += 1;

    for (const step of pattern.notes) {
      try {
        const startAt = now + step.startSec + 0.025;
        const stopAt = startAt + step.durationSec + 0.05;

        const gainNode = ctx.createGain();
        if (gainNode?.gain) {
          if (typeof gainNode.gain.setValueAtTime === 'function') {
            gainNode.gain.setValueAtTime(0.0001, startAt);
            gainNode.gain.linearRampToValueAtTime?.(step.gain, startAt + 0.025);
            gainNode.gain.exponentialRampToValueAtTime?.(0.0001, startAt + step.durationSec);
          } else {
            gainNode.gain.value = step.gain;
          }
        }
        gainNode.connect?.(ctx.destination);
        activeNodes.add(gainNode);

        const spawnOsc = (freq: number) => {
          const osc = ctx.createOscillator();
          osc.type = step.type || 'sine';
          if (osc.frequency && typeof osc.frequency.setValueAtTime === 'function') {
            osc.frequency.setValueAtTime(freq, startAt);
          } else if (osc.frequency) {
            osc.frequency.value = freq;
          }
          osc.connect?.(gainNode);
          activeNodes.add(osc);
          osc.onended = () => {
            activeNodes.delete(osc);
            try {
              osc.disconnect?.();
            } catch {
              // ignore
            }
            activeNodes.delete(gainNode);
            try {
              gainNode.disconnect?.();
            } catch {
              // ignore
            }
          };
          osc.start?.(startAt);
          osc.stop?.(stopAt);
        };

        spawnOsc(step.freq);
        if (step.freq2) {
          spawnOsc(step.freq2);
        }
      } catch {
        // tolerate partial oscillator mock errors cleanly
      }
    }

    notifyState();
    return true;
  };

  const stopAll = () => {
    playbackGeneration += 1;
    clearTimers();
    cleanupActiveNodes();
    if (mode !== 'idle' || activeCallId !== null || activeTuneId !== null || autoplayBlocked) {
      mode = 'idle';
      activeCallId = null;
      activeTuneId = null;
      autoplayBlocked = false;
      deps.onAutoplayBlockedChange?.(false);
      notifyState();
    }
  };

  const getPatternForCurrentState = (): TunePattern | null => {
    if ((mode === 'caller_tune' || mode === 'preview_caller_tune') && activeTuneId && activeTuneId !== 'off') {
      return getCallerTunePattern(normalizeCallerTune(activeTuneId) as Exclude<CallerTuneId, 'off'>);
    }
    if ((mode === 'ringtone' || mode === 'preview_ringtone') && activeTuneId && activeTuneId !== 'off') {
      return getRingtonePattern(normalizeRingtone(activeTuneId) as Exclude<RingtoneId, 'off'>);
    }
    return null;
  };

  const startIntervalLoop = (
    targetMode: 'caller_tune' | 'ringtone',
    cleanCallId: string,
    pattern: TunePattern,
    loopGeneration: number
  ) => {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    loopTimer = setInterval(() => {
      if (
        disposed ||
        mode !== targetMode ||
        activeCallId !== cleanCallId ||
        loopGeneration !== playbackGeneration
      ) {
        stopAll();
        return;
      }
      void schedulePatternOnce(pattern, loopGeneration);
    }, pattern.intervalMs);
  };

  const startLoop = (
    targetMode: 'caller_tune' | 'ringtone',
    callId: string,
    tuneId: CallerTuneId | RingtoneId
  ) => {
    if (disposed) return;
    const cleanCallId = (callId || '').trim();
    if (!cleanCallId || tuneId === 'off') {
      stopAll();
      return;
    }

    // Strict idempotent deduplication: never stack/duplicate identical active playback
    if (mode === targetMode && activeCallId === cleanCallId && activeTuneId === tuneId && loopTimer) {
      return;
    }

    playbackGeneration += 1;
    const loopGeneration = playbackGeneration;
    clearTimers();
    cleanupActiveNodes();

    mode = targetMode;
    activeCallId = cleanCallId;
    activeTuneId = tuneId;
    notifyState();

    const pattern = getPatternForCurrentState();
    if (!pattern) {
      stopAll();
      return;
    }

    void schedulePatternOnce(pattern, loopGeneration);
    startIntervalLoop(targetMode, cleanCallId, pattern, loopGeneration);
  };

  const startCallerTune = (callId: string, tuneId: CallerTuneId = 'default') => {
    const cleanTune = normalizeCallerTune(tuneId, 'default');
    startLoop('caller_tune', callId, cleanTune);
  };

  const startRingtone = (callId: string, ringtoneId: RingtoneId = 'default') => {
    const cleanTone = normalizeRingtone(ringtoneId, 'default');
    startLoop('ringtone', callId, cleanTone);
  };

  const startPreview = (
    kind: 'caller_tune' | 'ringtone',
    tuneId: CallerTuneId | RingtoneId,
    maxDurationMs: number = 4200
  ) => {
    if (disposed) return;
    const cleanTune =
      kind === 'caller_tune'
        ? normalizeCallerTune(tuneId, 'default')
        : normalizeRingtone(tuneId, 'default');

    playbackGeneration += 1;
    const previewGeneration = playbackGeneration;
    clearTimers();
    cleanupActiveNodes();

    if (cleanTune === 'off') {
      mode = 'idle';
      activeCallId = null;
      activeTuneId = null;
      setAutoplayBlocked(false);
      notifyState();
      return;
    }

    mode = kind === 'caller_tune' ? 'preview_caller_tune' : 'preview_ringtone';
    activeCallId = '__preview__';
    activeTuneId = cleanTune;
    notifyState();

    const pattern = getPatternForCurrentState();
    if (!pattern) {
      stopAll();
      return;
    }

    void schedulePatternOnce(pattern, previewGeneration);
    loopTimer = setInterval(() => {
      if (disposed || previewGeneration !== playbackGeneration || mode === 'idle') {
        stopAll();
        return;
      }
      void schedulePatternOnce(pattern, previewGeneration);
    }, pattern.intervalMs);

    previewTimeout = setTimeout(() => {
      if (previewGeneration === playbackGeneration) {
        stopAll();
      }
    }, maxDurationMs);
  };

  const unlockAudio = async (): Promise<boolean> => {
    if (disposed) return false;
    const gen = playbackGeneration;
    const ctx = await ensureAudioContext();
    if (!ctx || disposed) return false;
    if (gen !== playbackGeneration || mode === 'idle') {
      return true;
    }
    const pattern = getPatternForCurrentState();
    if (pattern) {
      await schedulePatternOnce(pattern, gen);
      if (
        !disposed &&
        gen === playbackGeneration &&
        (mode === 'caller_tune' || mode === 'ringtone') &&
        activeCallId
      ) {
        startIntervalLoop(mode, activeCallId, pattern, gen);
      }
    }
    return true;
  };

  const dispose = () => {
    disposed = true;
    stopAll();
    if (audioCtx && typeof audioCtx.close === 'function' && audioCtx.state !== 'closed') {
      void audioCtx.close().catch(() => {});
    }
    audioCtx = null;
  };

  const getState = (): CallAudioControllerSnapshot => ({
    mode,
    callId: activeCallId,
    tuneId: activeTuneId,
    autoplayBlocked,
    cycleCount,
  });

  return {
    startCallerTune,
    startRingtone,
    startPreview,
    stopAll,
    unlockAudio,
    dispose,
    getState,
  };
}

let sharedController: ReturnType<typeof createCallAudioController> | null = null;

export function getSharedCallAudioController() {
  if (!sharedController) {
    sharedController = createCallAudioController();
  }
  return sharedController;
}

export function speakIncomingCallAnnouncement(params: {
  callerName: string;
  mediaKind: 'audio' | 'video';
  language: 'en' | 'bn';
  onComplete?: () => void;
}): (() => void) {
  if (typeof window === 'undefined' || !window.speechSynthesis) {
    params.onComplete?.();
    return () => {};
  }

  let isCancelled = false;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    window.speechSynthesis.cancel();
    const cleanName = (params.callerName || '').trim() || (params.language === 'bn' ? 'অতিথি ব্যবহারকারী' : 'Guest user');
    const text =
      params.language === 'bn'
        ? `আপনার কাছে ${cleanName} এর একটি ${params.mediaKind === 'video' ? 'ভিডিও' : 'অডিও'} কল এসেছে।`
        : `You have an incoming ${params.mediaKind} call from ${cleanName}.`;

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = params.language === 'bn' ? 'bn-BD' : 'en-US';
    utterance.rate = 1.05;
    utterance.pitch = 1.15;
    utterance.volume = 1.0;

    const voices = window.speechSynthesis.getVoices();
    if (voices && voices.length > 0) {
      const preferred =
        voices.find(
          (v) =>
            (params.language === 'bn' ? v.lang.startsWith('bn') : v.lang.startsWith('en')) &&
            (v.name.toLowerCase().includes('female') ||
              v.name.toLowerCase().includes('woman') ||
              v.name.toLowerCase().includes('zira') ||
              v.name.toLowerCase().includes('sara') ||
              v.name.toLowerCase().includes('google'))
        ) ||
        voices.find((v) => (params.language === 'bn' ? v.lang.startsWith('bn') : v.lang.startsWith('en'))) ||
        voices[0];
      if (preferred) {
        utterance.voice = preferred;
      }
    }

    const handleNaturalComplete = () => {
      if (isCancelled) return;
      isCancelled = true;
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      params.onComplete?.();
    };

    utterance.onend = handleNaturalComplete;
    utterance.onerror = handleNaturalComplete;

    safetyTimer = setTimeout(handleNaturalComplete, 4500);

    window.speechSynthesis.speak(utterance);

    return () => {
      isCancelled = true;
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      try {
        window.speechSynthesis.cancel();
      } catch {}
      // Intentional cancellation: NEVER invoke onComplete or start ringtone
    };
  } catch {
    if (!isCancelled) {
      isCancelled = true;
      params.onComplete?.();
    }
    return () => {};
  }
}

