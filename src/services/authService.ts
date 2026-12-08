import { getSupabaseClient, isSupabaseConfigured } from '../lib/supabaseClient';
import { UserProfile, AppLanguage } from '../types';
import { normalizeCountryCode } from '../utils/profilePrivacy';
import {
  isValidCallerTuneId,
  isValidRingtoneId,
  loadStoredCallAudioPreferences,
  normalizeCallerTune,
  normalizeRingtone,
  saveStoredCallAudioPreferences,
} from '../lib/callAudio';

export interface AuthResponse {
  success: boolean;
  user?: UserProfile;
  error?: string;
  requiresEmailConfirmation?: boolean;
  message?: string;
  profileConfirmed?: boolean;
}

export interface RecoveryUrlInspection {
  hasError: boolean;
  hasImplicitTokens: boolean;
  hasRecoveryType: boolean;
  pkceCode: string | null;
  tokenHash: string | null;
  hasCallbackParams: boolean;
}

export function inspectRecoveryUrl(href: string): RecoveryUrlInspection {
  try {
    const url = new URL(href);
    const queryParams = url.searchParams;
    const rawHash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
    const hashParams = new URLSearchParams(rawHash);

    const hasError = Boolean(
      queryParams.get('error') ||
        queryParams.get('error_code') ||
        queryParams.get('error_description') ||
        hashParams.get('error') ||
        hashParams.get('error_code') ||
        hashParams.get('error_description')
    );

    const type = queryParams.get('type') || hashParams.get('type');
    const hasRecoveryType = type === 'recovery';
    const hasImplicitTokens = Boolean(hashParams.get('access_token') && hashParams.get('refresh_token'));
    const pkceCode = queryParams.get('code');
    const tokenHash = queryParams.get('token_hash');

    const hasCallbackParams = Boolean(
      hasError ||
        hasImplicitTokens ||
        pkceCode ||
        (tokenHash && hasRecoveryType)
    );

    return {
      hasError,
      hasImplicitTokens,
      hasRecoveryType,
      pkceCode,
      tokenHash,
      hasCallbackParams,
    };
  } catch {
    return {
      hasError: false,
      hasImplicitTokens: false,
      hasRecoveryType: false,
      pkceCode: null,
      tokenHash: null,
      hasCallbackParams: false,
    };
  }
}

export function stripRecoveryUrlParams(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    let modified = false;

    const sensitiveQueryKeys = [
      'code',
      'token_hash',
      'type',
      'flow_id',
      'error',
      'error_code',
      'error_description',
    ];
    for (const key of sensitiveQueryKeys) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        modified = true;
      }
    }

    if (url.hash) {
      const rawHash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
      const hashParams = new URLSearchParams(rawHash);
      const sensitiveHashKeys = [
        'access_token',
        'refresh_token',
        'provider_token',
        'provider_refresh_token',
        'expires_in',
        'expires_at',
        'token_type',
        'type',
        'error',
        'error_code',
        'error_description',
      ];
      let hashModified = false;
      for (const key of sensitiveHashKeys) {
        if (hashParams.has(key)) {
          hashParams.delete(key);
          hashModified = true;
        }
      }
      if (hashModified) {
        const remainingHash = hashParams.toString();
        url.hash = remainingHash ? `#${remainingHash}` : '';
        modified = true;
      }
    }

    if (modified) {
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    }
  } catch {
    // Ignore URL parsing issues safely without logging callback URLs
  }
}

function sanitizeAuthError(rawError: any): string {
  if (!rawError) return 'An unexpected authentication error occurred. Please try again.';

  let msg = '';
  if (typeof rawError === 'string') {
    msg = rawError;
  } else if (typeof rawError === 'object' && rawError !== null) {
    if (typeof rawError.message === 'string') {
      msg = rawError.message;
    } else if (typeof rawError.error === 'string') {
      msg = rawError.error;
    } else if (typeof rawError.toString === 'function') {
      msg = rawError.toString();
    }
  }

  if (msg.includes('User already registered') || msg.includes('already exists')) {
    return 'An account with this email address already exists. Please sign in instead.';
  }
  if (msg.includes('Invalid login credentials')) {
    return 'Invalid email or password. Please try again.';
  }
  if (msg.includes('Password should be at least')) {
    return 'Password must be at least 6 characters long.';
  }
  if (msg.includes('New password should be different')) {
    return 'Your new password must be different from your previous password.';
  }
  if (msg.includes('weak_password') || msg.includes('Password is known to be weak')) {
    return 'Please choose a stronger password (at least 6 characters).';
  }
  if (msg.includes('Auth session missing') || msg.includes('session_not_found')) {
    return 'Your recovery session is invalid or has expired. Please request a new password reset link.';
  }
  if (msg.includes('Email not confirmed')) {
    return 'Email confirmation is required. Please check your inbox.';
  }
  if (msg.includes('Too many requests') || msg.includes('rate limit')) {
    return 'Too many attempts. Please wait a few minutes and try again.';
  }

  // All unknown provider, SQL, PostgREST internal messages, relation/column errors, stack traces, or non-string values
  return 'An unexpected authentication error occurred. Please try again.';
}

const MEMBER_AGE_DECL_STORAGE_PREFIX = 'vx_member_age_dec_';

export function persistMemberAgeDeclaration(userId: string, accepted: boolean): void {
  if (!userId || typeof localStorage === 'undefined') return;
  const key = `${MEMBER_AGE_DECL_STORAGE_PREFIX}${userId}`;
  try {
    if (!accepted) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(
      key,
      JSON.stringify({
        userId,
        accepted: true,
        updatedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage failures safely
  }
}

export function getPersistedMemberAgeDeclaration(userId: string): boolean {
  if (!userId || typeof localStorage === 'undefined') return false;
  try {
    const raw = localStorage.getItem(`${MEMBER_AGE_DECL_STORAGE_PREFIX}${userId}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Boolean(parsed && parsed.userId === userId && parsed.accepted === true);
  } catch {
    return false;
  }
}

export function clearPersistedMemberAgeDeclaration(userId?: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (userId) {
      localStorage.removeItem(`${MEMBER_AGE_DECL_STORAGE_PREFIX}${userId}`);
      return;
    }
    const keysToDelete: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(MEMBER_AGE_DECL_STORAGE_PREFIX)) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore
  }
}

async function detectApproxCountryViaGeoApi(): Promise<string | undefined> {
  if (typeof fetch !== 'function') return undefined;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 1500) : null;
  try {
    const res = await fetch('/api/geo/country', {
      method: 'GET',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return undefined;
    const data = (await res.json().catch(() => null)) as { countryCode?: string | null } | null;
    return normalizeCountryCode(data?.countryCode);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const authService = {
  /**
   * Detect approximate ISO-3166 alpha-2 country from server/edge endpoint.
   */
  detectApproxCountry(): Promise<string | undefined> {
    return detectApproxCountryViaGeoApi();
  },

  /**
   * Register a new user with Supabase Auth.
   * Profile record initialization is handled authoritatively and idempotently
   * by the PostgreSQL database trigger (handle_new_user_profile) on auth.users.
   */
  async register(
    email: string,
    password: string,
    nickname: string,
    gender: string = 'prefer_not_to_say',
    languagePref: AppLanguage = 'en',
    ageDeclarationAccepted: boolean = false,
    preferredCountry?: string
  ): Promise<AuthResponse> {
    const supabase = getSupabaseClient();
    const sanitizedNick = nickname.trim().slice(0, 32) || email.split('@')[0] || 'User';
    const hasAccepted18 = Boolean(ageDeclarationAccepted);
    const initialCountry = normalizeCountryCode(preferredCountry) || (await detectApproxCountryViaGeoApi());

    if (!supabase) {
      // Offline / Local Simulation Mode fallback
      const simulatedUser: UserProfile = {
        id: `usr_${Date.now()}`,
        email,
        nickname: sanitizedNick,
        gender: gender as any,
        ...(initialCountry ? { country: initialCountry, showCountry: true } : {}),
        isGuest: false,
        is18Verified: false,
        ageDeclarationAccepted: hasAccepted18,
        verificationMethod: hasAccepted18 ? 'self_declaration' : 'pending',
        avatar: '🛡️',
        languagePreference: languagePref,
        safeFilterEnabled: true,
        notificationSounds: true,
        audioCallEnabled: true,
        videoCallEnabled: true,
        createdAt: new Date().toISOString(),
      };
      // Simulation mode must never claim database profile confirmation
      return { success: true, user: simulatedUser, profileConfirmed: false };
    }

    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: `${window.location.origin}/dashboard`,
          data: {
            nickname: sanitizedNick,
            avatar_url: '🛡️',
            gender,
            ...(initialCountry ? { country: initialCountry, showCountry: true } : {}),
            ...(hasAccepted18 ? { ageDeclarationAccepted: true } : {}),
          },
        },
      });

      if (error) {
        return { success: false, error: sanitizeAuthError(error) };
      }

      if (!data.user) {
        return { success: false, error: 'Registration failed: No user returned.' };
      }

      // If email confirmation is required, data.session is null/undefined.
      // The user record and database trigger profile have been created.
      if (!data.session) {
        return {
          success: true,
          requiresEmailConfirmation: true,
          message: 'Registration successful! Please check your email to confirm your account before logging in.',
          profileConfirmed: false,
        };
      }

      const authUserWithDeclaration =
        hasAccepted18 || initialCountry
          ? {
              ...data.user,
              user_metadata: {
                ...(data.user.user_metadata || {}),
                ...(hasAccepted18 ? { ageDeclarationAccepted: true } : {}),
                ...(initialCountry && !data.user.user_metadata?.country
                  ? { country: initialCountry, showCountry: true }
                  : {}),
              },
            }
          : data.user;

      // Fetch actual database record strictly without presentation fallback (requireDatabaseRecord = true)
      const profile = await this.getProfile(data.user.id, authUserWithDeclaration, true);
      if (profile) {
        if (profile.ageDeclarationAccepted) {
          persistMemberAgeDeclaration(profile.id, true);
        }
        return { success: true, user: profile, profileConfirmed: true };
      }

      // If session exists but profile cannot be retrieved or confirmed from database, do not claim success.
      return {
        success: false,
        error: 'Account created, but database profile initialization could not be confirmed. Please sign in to complete account setup.',
        profileConfirmed: false,
      };
    } catch (err: any) {
      return { success: false, error: sanitizeAuthError(err) };
    }
  },

  /**
   * Sign in an existing user with email and password
   */
  async login(email: string, password: string): Promise<AuthResponse> {
    const supabase = getSupabaseClient();
    if (!supabase) {
      const simulatedUser: UserProfile = {
        id: `usr_${Date.now()}`,
        email,
        nickname: email.split('@')[0],
        isGuest: false,
        is18Verified: false,
        verificationMethod: 'pending',
        avatar: '🛡️',
        languagePreference: 'en',
        safeFilterEnabled: true,
        notificationSounds: true,
        audioCallEnabled: true,
        videoCallEnabled: true,
        createdAt: new Date().toISOString(),
      };
      return { success: true, user: simulatedUser };
    }

    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        return { success: false, error: sanitizeAuthError(error) };
      }

      if (!data.user) {
        return { success: false, error: 'Login failed: Invalid credentials.' };
      }

      // Retrieve full profile from database and merge auth metadata
      const profile = await this.getProfile(data.user.id, data.user);
      if (!profile) {
        return {
          success: false,
          error: 'Your account has been deactivated or suspended. Please contact an administrator.',
        };
      }
      return { success: true, user: profile };
    } catch (err: any) {
      return { success: false, error: sanitizeAuthError(err) };
    }
  },

  /**
   * Sign out current user from Supabase Auth
   */
  async logout(): Promise<void> {
    clearPersistedMemberAgeDeclaration();
    const supabase = getSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut();
    }
  },

  /**
   * Clear temporary local Supabase session after password recovery completion
   * without affecting independent guest sessions or other devices.
   */
  async clearRecoverySession(): Promise<void> {
    clearPersistedMemberAgeDeclaration();
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.auth.signOut({ scope: 'local' });
      } catch {
        // Best-effort cleanup after confirmed password update
      }
    }
  },

  /**
   * Persist self-declared 18+ age declaration status in Supabase Auth user_metadata
   * so members confirm once and retain that declaration across sessions and devices.
   * Never sets trusted third-party verification flags (is_18_verified / is18Verified).
   */
  async updateAgeDeclarationPreference(accepted: boolean): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    const nextAccepted = Boolean(accepted);
    if (!supabase) {
      return { success: true };
    }

    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      const sessionUser = sessionData?.session?.user;
      if (sessionError || !sessionUser?.id) {
        return {
          success: false,
          error: 'Authentication required: No active member session found. Please sign in again.',
        };
      }

      if (nextAccepted && sessionUser.user_metadata?.ageDeclarationAccepted === true) {
        persistMemberAgeDeclaration(sessionUser.id, true);
        return { success: true };
      }

      if (typeof supabase.auth?.updateUser !== 'function') {
        return {
          success: false,
          error: 'Account metadata service is unavailable. Could not persist 18+ declaration.',
        };
      }

      const { data: updateData, error: updateError } = await supabase.auth.updateUser({
        data: {
          ageDeclarationAccepted: nextAccepted,
        },
      });

      if (updateError) {
        return {
          success: false,
          error: sanitizeAuthError(updateError),
        };
      }

      if (updateData?.user?.id && updateData.user.id !== sessionUser.id) {
        return {
          success: false,
          error: 'Authentication mismatch while saving 18+ age declaration.',
        };
      }

      persistMemberAgeDeclaration(sessionUser.id, nextAccepted);
      return { success: true };
    } catch (err: any) {
      return {
        success: false,
        error: sanitizeAuthError(err),
      };
    }
  },

  /**
   * Request password recovery email via Supabase Auth.
   * Fails closed if Supabase client is unavailable or origin cannot be determined.
   */
  async requestPasswordReset(email: string): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return {
        success: false,
        error: 'Authentication service is unavailable. Unable to send password recovery email.',
      };
    }

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      return {
        success: false,
        error: 'Please enter a valid email address.',
      };
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    if (!origin) {
      return {
        success: false,
        error: 'Unable to determine application origin for password reset redirect.',
      };
    }

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
        redirectTo: `${origin}/user/reset-password`,
      });
      if (error) return { success: false, error: sanitizeAuthError(error) };
      return { success: true };
    } catch (err: any) {
      return { success: false, error: sanitizeAuthError(err) };
    }
  },

  /**
   * Establish and validate a Supabase password recovery session from callback URL or SDK state.
   * Supports PKCE (?code=), implicit hash (#access_token=...&type=recovery), and token_hash (?token_hash=...&type=recovery).
   * Never trusts URL parameters alone and never treats an unrelated normal session as recovery proof.
   */
  async processRecoveryCallback(
    initialInspection: RecoveryUrlInspection,
    hasRecoveryEventFired: () => boolean
  ): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return {
        success: false,
        error: 'Authentication service is unavailable. Unable to verify password reset link.',
      };
    }

    if (initialInspection.hasError) {
      return {
        success: false,
        error: 'This password reset link is invalid or has expired. Please request a new reset link.',
      };
    }

    try {
      // Wait for GoTrueClient initialization (and any automatic detectSessionInUrl handling)
      const { data: initialSessionData, error: initialSessionError } = await supabase.auth.getSession();

      // Allow queued PASSWORD_RECOVERY subscriber notification from _initialize() to run
      await new Promise((resolve) => setTimeout(resolve, 0));

      if (hasRecoveryEventFired()) {
        stripRecoveryUrlParams();
        return { success: true };
      }

      if (initialSessionError) {
        return {
          success: false,
          error: 'This password reset link is invalid or has expired. Please request a new reset link.',
        };
      }

      const currentInspection =
        typeof window !== 'undefined' ? inspectRecoveryUrl(window.location.href) : initialInspection;

      // Token-hash recovery callback (?token_hash=...&type=recovery)
      if (initialInspection.tokenHash && initialInspection.hasRecoveryType) {
        const { data: otpData, error: otpError } = await supabase.auth.verifyOtp({
          token_hash: initialInspection.tokenHash,
          type: 'recovery',
        });
        if (otpError || !otpData?.session?.access_token) {
          return {
            success: false,
            error: 'This password reset link is invalid or has expired. Please request a new reset link.',
          };
        }
        stripRecoveryUrlParams();
        return { success: true };
      }

      // PKCE recovery callback: exchange ONLY if ?code= was not already consumed by _initialize()
      if (initialInspection.pkceCode && currentInspection.pkceCode) {
        const { data: exchangeData, error: exchangeError } = await supabase.auth.exchangeCodeForSession(
          initialInspection.pkceCode
        );
        if (exchangeError || !exchangeData?.session?.access_token) {
          return {
            success: false,
            error:
              'This password reset link is invalid, expired, or was opened in a different browser. Please request a new reset link.',
          };
        }
        stripRecoveryUrlParams();
        return { success: true };
      }

      // Implicit hash recovery where SDK cleared hash and established session
      if (
        initialInspection.hasImplicitTokens &&
        initialInspection.hasRecoveryType &&
        !currentInspection.hasImplicitTokens &&
        initialSessionData?.session?.access_token
      ) {
        stripRecoveryUrlParams();
        return { success: true };
      }

      return {
        success: false,
        error: 'No valid password recovery session was found. Please request a new password reset link.',
      };
    } catch {
      return {
        success: false,
        error: 'Unable to verify password recovery link. Please request a new reset link.',
      };
    }
  },

  /**
   * Update password for an active recovery or authenticated session.
   * Fails closed if Supabase client or active session is unavailable.
   * Does not silently trim or modify the provided password.
   */
  async updatePassword(newPassword: string): Promise<{ success: boolean; error?: string }> {
    if (!newPassword || newPassword.length < 6) {
      return {
        success: false,
        error: 'Password must be at least 6 characters long.',
      };
    }

    const supabase = getSupabaseClient();
    if (!supabase) {
      return {
        success: false,
        error: 'Authentication service is unavailable. Unable to update password.',
      };
    }

    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData?.session?.access_token) {
        return {
          success: false,
          error: 'Your recovery session is invalid or has expired. Please request a new password reset link.',
        };
      }

      const { data, error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        return { success: false, error: sanitizeAuthError(error) };
      }
      if (!data?.user) {
        return {
          success: false,
          error: 'Password update could not be confirmed. Please try again.',
        };
      }

      return { success: true };
    } catch (err: any) {
      return { success: false, error: sanitizeAuthError(err) };
    }
  },

  /**
   * Restore active session on initial page load
   */
  async restoreSession(): Promise<UserProfile | null> {
    const supabase = getSupabaseClient();
    if (!supabase) return null;

    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session?.user) {
        return await this.getProfile(data.session.user.id, data.session.user);
      }
      return null;
    } catch {
      return null;
    }
  },

  /**
   * Fetch profile record from public.profiles
   */
  async getProfile(
    userId: string,
    authUser?: any,
    requireDatabaseRecord: boolean = false,
    overrideClient?: any
  ): Promise<UserProfile | null> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) return null;

    try {
      const { data, error, status } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();

      // Get metadata from authUser if provided, or try to fetch current authenticated user
      let metadata = authUser?.user_metadata || {};
      if (
        (!metadata?.gender ||
          metadata?.ageDeclarationAccepted === undefined ||
          metadata?.country === undefined ||
          metadata?.showCountry === undefined) &&
        typeof supabase.auth?.getUser === 'function'
      ) {
        try {
          const { data: userRes } = await supabase.auth.getUser();
          if (userRes?.user?.id === userId && userRes.user.user_metadata) {
            metadata = { ...userRes.user.user_metadata, ...metadata };
          }
        } catch {
          // non-fatal fallback if auth user metadata fetch fails
        }
      }

      const hasMetadataDeclaration =
        metadata?.ageDeclarationAccepted !== undefined
          ? Boolean(metadata.ageDeclarationAccepted)
          : authUser?.user_metadata?.ageDeclarationAccepted !== undefined
          ? Boolean(authUser.user_metadata.ageDeclarationAccepted)
          : undefined;

      const restoredAgeDeclaration =
        hasMetadataDeclaration !== undefined
          ? hasMetadataDeclaration
          : !requireDatabaseRecord && getPersistedMemberAgeDeclaration(userId);

      if (error) {
        // Detailed logging for PostgREST errors (e.g. PGRST205 / 404)
        console.warn(`[VX-AUTH] Profile fetch error for ${userId.slice(0, 8)}:`, {
          code: error.code,
          message: error.message,
          status,
          hint: error.hint
        });

        // When requireDatabaseRecord is true (e.g. during registration confirmation),
        // strictly require an actual database row and never return an Auth metadata fallback.
        if (requireDatabaseRecord) {
          return null;
        }

        // For non-registration flows (e.g. presentation fallback during minor read replica lag),
        // construct presentation representation if user exists in Auth.
        if (status === 404) {
          const { data: { user } } = await supabase.auth.getUser();
          if (user && user.id === userId) {
             const fallbackCountry = normalizeCountryCode(user.user_metadata?.country ?? user.user_metadata?.cty);
             const fallbackShowCountry =
               user.user_metadata?.showCountry !== false && user.user_metadata?.show_country !== false;
             const localAudioPrefs = loadStoredCallAudioPreferences(user.id, false);
             return {
               id: user.id,
               nickname: user.user_metadata?.nickname || user.email?.split('@')[0] || 'User',
               avatar: user.user_metadata?.avatar_url || '🛡️',
               gender: user.user_metadata?.gender,
               ...(fallbackCountry ? { country: fallbackCountry } : {}),
               showCountry: fallbackShowCountry,
               isGuest: false,
               is18Verified: false,
               ageDeclarationAccepted: restoredAgeDeclaration,
               verificationMethod: restoredAgeDeclaration ? 'self_declaration' : 'pending',
               languagePreference: 'en',
               safeFilterEnabled: true,
               notificationSounds: true,
               audioCallEnabled: true,
               videoCallEnabled: true,
               callerTune: normalizeCallerTune(
                 user.user_metadata?.callerTune ?? user.user_metadata?.caller_tune,
                 localAudioPrefs.callerTune
               ),
               ringtone: normalizeRingtone(user.user_metadata?.ringtone, localAudioPrefs.ringtone),
               createdAt: user.created_at,
             };
          }
        }
        return null;
      }

      if (!data) return null;

      const standingStatus = typeof data.account_status === 'string' ? data.account_status.toLowerCase() : 'active';
      if (data.deleted_at || standingStatus === 'deactivated' || standingStatus === 'banned') {
        clearPersistedMemberAgeDeclaration();
        try {
          await supabase.auth.signOut({ scope: 'local' });
        } catch {
          // Best-effort local sign-out for deactivated/banned accounts
        }
        return null;
      }

      if (hasMetadataDeclaration !== undefined) {
        persistMemberAgeDeclaration(data.id, hasMetadataDeclaration);
      } else if (restoredAgeDeclaration) {
        persistMemberAgeDeclaration(data.id, true);
      }

      const isDb18Verified = Boolean(data.is_18_verified);
      const resolvedCountry = normalizeCountryCode(metadata?.country ?? metadata?.cty ?? data.country);
      const resolvedShowCountry =
        metadata?.showCountry !== false &&
        metadata?.show_country !== false &&
        data.show_country !== false;
      const resolvedShowGender =
        metadata?.showGender !== false &&
        metadata?.show_gender !== false &&
        data.show_gender !== false;
      const resolvedShowAge =
        metadata?.showAge !== false &&
        metadata?.show_age !== false &&
        data.show_age !== false;

      const localAudioPrefs = loadStoredCallAudioPreferences(data.id, false);
      const resolvedCallerTune = normalizeCallerTune(
        metadata?.callerTune ?? metadata?.caller_tune ?? authUser?.user_metadata?.callerTune,
        localAudioPrefs.callerTune
      );
      const resolvedRingtone = normalizeRingtone(
        metadata?.ringtone ?? authUser?.user_metadata?.ringtone,
        localAudioPrefs.ringtone
      );

      return {
        id: data.id,
        nickname: data.nickname,
        avatar: data.avatar_url || '🛡️',
        gender: metadata.gender,
        ...(resolvedCountry ? { country: resolvedCountry } : {}),
        showCountry: resolvedShowCountry,
        showGender: resolvedShowGender,
        showAge: resolvedShowAge,
        bio: data.bio || '',
        isGuest: false,
        is18Verified: isDb18Verified,
        ageDeclarationAccepted: restoredAgeDeclaration,
        verifiedAt: data.verified_at,
        verificationMethod: isDb18Verified
          ? data.verification_method
          : restoredAgeDeclaration
          ? 'self_declaration'
          : data.verification_method,
        languagePreference: 'en',
        safeFilterEnabled: Boolean(data.safe_filter_enabled),
        notificationSounds: Boolean(data.notification_sounds),
        audioCallEnabled: data.audio_call_enabled !== false,
        videoCallEnabled: data.video_call_enabled !== false,
        callerTune: resolvedCallerTune,
        ringtone: resolvedRingtone,
        role: data.role || 'user',
        createdAt: data.created_at,
      };
    } catch (e) {
      console.error('[VX-AUTH] Unexpected profile fetch exception:', e);
      return null;
    }
  },

  /**
   * Update user profile in public.profiles table via authenticated Worker audit layer.
   * Fails closed if Supabase client or authenticated member session is unavailable.
   */
  async updateProfile(userId: string, updates: Partial<UserProfile>): Promise<{ success: boolean; error?: string }> {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return {
        success: false,
        error: 'Database service is unavailable. Profile changes could not be saved.',
      };
    }

    try {
      // Resolve active session token for authoritative server-side verification
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      const token = sessionData?.session?.access_token;
      const sessionUserId = sessionData?.session?.user?.id;

      if (sessionError || !token) {
        console.warn('[authService] Profile update aborted: No active member session found.');
        return {
          success: false,
          error: 'Authentication required: No active member session found. Please sign in again.',
        };
      }

      if (sessionUserId && userId && sessionUserId !== userId) {
        console.warn('[authService] Profile update aborted: Session user mismatch.');
        return {
          success: false,
          error: 'Authentication mismatch. Please sign in again.',
        };
      }

      // Build payload using only supported, non-privileged profile fields.
      // Trusted verification fields and role fields must never be sent on generic profile updates.
      const supportedUpdates: Record<string, unknown> = {};
      if (updates.nickname !== undefined) supportedUpdates.nickname = updates.nickname;
      if (updates.bio !== undefined) supportedUpdates.bio = updates.bio;
      if (updates.avatar !== undefined) supportedUpdates.avatar = updates.avatar;
      if (updates.safeFilterEnabled !== undefined) supportedUpdates.safeFilterEnabled = updates.safeFilterEnabled;
      if (updates.notificationSounds !== undefined) supportedUpdates.notificationSounds = updates.notificationSounds;
      if (typeof updates.audioCallEnabled === 'boolean') supportedUpdates.audioCallEnabled = updates.audioCallEnabled;
      if (typeof updates.videoCallEnabled === 'boolean') supportedUpdates.videoCallEnabled = updates.videoCallEnabled;
      if (updates.country !== undefined) {
        if (updates.country === '' || updates.country === null) {
          supportedUpdates.country = '';
        } else {
          const normalized = normalizeCountryCode(updates.country);
          if (!normalized) {
            return { success: false, error: 'Invalid country selection.' };
          }
          supportedUpdates.country = normalized;
        }
      }
      if (typeof updates.showCountry === 'boolean') {
        supportedUpdates.showCountry = updates.showCountry;
      }
      if (updates.callerTune !== undefined) {
        if (!isValidCallerTuneId(updates.callerTune)) {
          return { success: false, error: 'Invalid caller tune selection.' };
        }
        supportedUpdates.callerTune = updates.callerTune;
      }
      if (updates.ringtone !== undefined) {
        if (!isValidRingtoneId(updates.ringtone)) {
          return { success: false, error: 'Invalid ringtone selection.' };
        }
        supportedUpdates.ringtone = updates.ringtone;
      }

      // Route via authoritative Worker audit layer
      const res = await fetch('/api/auth/profile/update', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ updates: supportedUpdates }),
      });

      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        console.error(`[authService] Worker profile update failed (HTTP ${res.status}).`);
        if (res.status === 401) {
          return {
            success: false,
            error: 'Your session is invalid or has expired. Please sign in again.',
          };
        }
        if (res.status === 403) {
          return {
            success: false,
            error: 'Profile updates are restricted to registered members.',
          };
        }
        if (res.status === 404) {
          return {
            success: false,
            error: 'Profile record could not be found. Please sign in again.',
          };
        }
        if (res.status === 400) {
          return {
            success: false,
            error: 'Invalid profile update request. Please review your input and try again.',
          };
        }
        if (res.status === 503) {
          return {
            success: false,
            error: 'Profile persistence service is unavailable. Please try again later.',
          };
        }
        return {
          success: false,
          error: 'Unable to save profile changes right now. Please try again.',
        };
      }

      if (!data || typeof data !== 'object' || data.success !== true) {
        console.error('[authService] Worker returned non-confirming or malformed profile update response.');
        return {
          success: false,
          error: 'Server did not confirm that profile changes were saved.',
        };
      }

      if (
        (supportedUpdates.country !== undefined ||
          supportedUpdates.showCountry !== undefined ||
          supportedUpdates.callerTune !== undefined ||
          supportedUpdates.ringtone !== undefined) &&
        typeof supabase.auth?.updateUser === 'function'
      ) {
        await supabase.auth
          .updateUser({
            data: {
              ...(supportedUpdates.country !== undefined ? { country: supportedUpdates.country || null } : {}),
              ...(supportedUpdates.showCountry !== undefined ? { showCountry: supportedUpdates.showCountry } : {}),
              ...(supportedUpdates.callerTune !== undefined ? { callerTune: supportedUpdates.callerTune } : {}),
              ...(supportedUpdates.ringtone !== undefined ? { ringtone: supportedUpdates.ringtone } : {}),
            },
          })
          .catch(() => {});
      }

      if (supportedUpdates.callerTune !== undefined || supportedUpdates.ringtone !== undefined) {
        saveStoredCallAudioPreferences(
          sessionUserId || userId,
          {
            ...(supportedUpdates.callerTune !== undefined
              ? { callerTune: supportedUpdates.callerTune as UserProfile['callerTune'] }
              : {}),
            ...(supportedUpdates.ringtone !== undefined
              ? { ringtone: supportedUpdates.ringtone as UserProfile['ringtone'] }
              : {}),
          },
          false
        );
      }

      return { success: true };
    } catch (err) {
      console.error('[authService] Unexpected error during profile update audit:', err);
      return {
        success: false,
        error: 'Network error while saving profile changes. Please check your connection and try again.',
      };
    }
  },

  /**
   * Upload custom profile picture for authenticated member
   */
  async uploadAvatar(file: File): Promise<{ success: boolean; avatarUrl?: string; error?: string }> {
    if (!file || typeof file.size !== 'number' || file.size === 0) {
      return { success: false, error: 'Please select a valid image file.' };
    }
    if (file.size > 5 * 1024 * 1024) {
      return { success: false, error: 'File exceeds 5 MB size limit.' };
    }
    const allowedTypes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
    if (file.type && !allowedTypes.has(file.type.toLowerCase())) {
      return { success: false, error: 'Unsupported format. Please upload JPG, PNG, WebP, or GIF.' };
    }

    const supabase = getSupabaseClient();
    if (!supabase) {
      return { success: false, error: 'Database service is unavailable.' };
    }

    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      const token = sessionData?.session?.access_token;
      if (sessionError || !token) {
        return { success: false, error: 'Authentication required: No active member session found.' };
      }

      const formData = new FormData();
      formData.append('file', file);

      const res = await fetch('/api/profile/avatar/upload', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
        },
        body: formData,
      });

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        avatarUrl?: string;
        error?: string;
      };
      if (!res.ok || !data?.success || typeof data.avatarUrl !== 'string' || !data.avatarUrl.startsWith('/api/profile/avatar/')) {
        return { success: false, error: data?.error || 'Failed to upload profile picture.' };
      }

      return { success: true, avatarUrl: data.avatarUrl };
    } catch {
      return { success: false, error: 'Network error uploading profile picture. Please try again.' };
    }
  },

  /**
   * Account deletion workflow foundation
   */
  async requestAccountDeletion(): Promise<{ success: boolean; message: string }> {
    const supabase = getSupabaseClient();
    let token: string | null = null;

    if (supabase) {
      try {
        const { data } = await supabase.auth.getSession();
        token = data?.session?.access_token || null;
      } catch {
        token = null;
      }
    }

    if (!token) {
      return {
        success: false,
        message: 'Authentication required: No active member session found.',
      };
    }

    try {
      const res = await fetch('/api/auth/delete-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });

      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        const errMessage = data?.error || data?.message || `Server rejected account deletion (HTTP ${res.status}).`;
        return { success: false, message: errMessage };
      }

      if (data && data.success === true) {
        return { success: true, message: data.message || 'Account successfully deleted.' };
      }

      return {
        success: false,
        message: data?.error || data?.message || 'Server did not confirm account deletion.',
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Network error during account deletion request.',
      };
    }
  },
};
