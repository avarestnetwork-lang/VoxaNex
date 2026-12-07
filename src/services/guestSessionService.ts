import { AppLanguage, UserProfile } from '../types';

export interface ValidatedGuestSession {
  id: string;
  token: string;
  nickname: string;
  avatar: string;
  gender?: string;
  country?: string;
  languagePref: AppLanguage;
  is18Verified: boolean;
  ageDeclarationAccepted?: boolean;
  expiresAt: number;
}

const STORAGE_KEY = 'vx_guest_token';

export const guestSessionService = {
  /**
   * Request a cryptographically signed guest session from the trusted backend
   */
  async createSession(params: {
    nickname: string;
    avatar: string;
    gender?: string;
    country?: string;
    languagePref: AppLanguage;
    is18Verified?: boolean;
    ageDeclarationAccepted?: boolean;
  }): Promise<{ success: boolean; session?: ValidatedGuestSession; error?: string }> {
    try {
      const response = await fetch('/api/guest/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });

      if (!response.ok) {
        const err = (await response.json()) as { error?: string };
        return { success: false, error: err.error || 'Failed to issue guest session' };
      }

      const data = (await response.json()) as { success?: boolean; session?: ValidatedGuestSession; error?: string };
      if (data.success && data.session) {
        localStorage.setItem(STORAGE_KEY, data.session.token);
        return { success: true, session: data.session };
      }
      return { success: false, error: 'Malformed server response' };
    } catch {
      // Offline fallback: Generate client session record strictly in local development mode
      if (import.meta.env.DEV) {
        const fallbackToken = `vx_gst_local_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const fallbackSession: ValidatedGuestSession = {
          id: `guest_${Date.now()}`,
          token: fallbackToken,
          nickname: params.nickname,
          avatar: params.avatar,
          gender: params.gender,
          ...(params.country ? { country: params.country } : {}),
          languagePref: params.languagePref,
          is18Verified: false,
          ageDeclarationAccepted: Boolean(params.ageDeclarationAccepted ?? params.is18Verified),
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        };
        localStorage.setItem(STORAGE_KEY, fallbackToken);
        return { success: true, session: fallbackSession };
      }
      return { success: false, error: 'Network error connecting to guest session service.' };
    }
  },

  /**
   * Validate an existing token against the server
   */
  async validateSession(token?: string): Promise<{
    valid: boolean;
    session?: Partial<ValidatedGuestSession>;
    status?: 'valid' | 'invalid' | 'network_error';
    error?: string;
  }> {
    const targetToken = token || (typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null);
    if (!targetToken) {
      return { valid: false, status: 'invalid', error: 'No guest session token found.' };
    }

    try {
      const response = await fetch('/api/guest/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: targetToken }),
      });

      if (response.status >= 500 || response.status === 429 || response.status === 408) {
        return {
          valid: false,
          status: 'network_error',
          error: `Guest session validation temporarily unavailable (HTTP ${response.status}).`,
        };
      }

      if (!response.ok) {
        const errData = (await response.json().catch(() => ({}))) as { error?: string };
        return {
          valid: false,
          status: 'invalid',
          error: errData.error || 'Guest session is invalid, expired, or revoked.',
        };
      }

      const data = (await response.json()) as {
        valid?: boolean;
        session?: Partial<ValidatedGuestSession>;
        error?: string;
      };
      if (Boolean(data.valid)) {
        return { valid: true, session: data.session, status: 'valid' };
      }
      return {
        valid: false,
        status: 'invalid',
        error: data.error || 'Guest session is invalid, expired, or revoked.',
      };
    } catch {
      // Distinguish connectivity errors from authoritative session invalidation
      return {
        valid: false,
        status: 'network_error',
        error: 'Network error validating guest session.',
      };
    }
  },

  /**
   * Update and persist 18+ self-declaration claim inside the server-signed guest session token
   */
  async updateAgeDeclaration(
    accepted: boolean,
    token?: string
  ): Promise<{ success: boolean; session?: ValidatedGuestSession; status?: number; error?: string }> {
    const targetToken =
      token || (typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null);
    if (!targetToken) {
      return { success: false, status: 401, error: 'No active guest session token found.' };
    }

    try {
      const response = await fetch('/api/guest/session/age-declaration', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${targetToken}`,
        },
        body: JSON.stringify({ token: targetToken, accepted: Boolean(accepted) }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        session?: ValidatedGuestSession;
        error?: string;
      };

      if (!response.ok || !data?.success || !data?.session) {
        return {
          success: false,
          status: response.status,
          error: data?.error || `Failed to confirm 18+ age declaration (HTTP ${response.status}).`,
        };
      }

      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, data.session.token);
      }
      return { success: true, session: data.session };
    } catch {
      return {
        success: false,
        error: 'Network error confirming 18+ age declaration. Please try again.',
      };
    }
  },

  /**
   * Revoke active guest session
   */
  async revokeSession(): Promise<{ success: boolean; error?: string }> {
    const token = localStorage.getItem(STORAGE_KEY);
    if (!token) {
      return { success: true };
    }

    try {
      const response = await fetch('/api/guest/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });

      if (!response.ok) {
        const err = (await response.json().catch(() => ({}))) as { error?: string };
        const errorMessage = err.error || `Revocation failed (HTTP ${response.status})`;
        return { success: false, error: errorMessage };
      }

      localStorage.removeItem(STORAGE_KEY);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error during session revocation' };
    }
  },

  /**
   * Upload custom profile picture for guest session
   */
  async uploadAvatar(file: File, token?: string): Promise<{ success: boolean; avatarUrl?: string; error?: string }> {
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

    const targetToken = token || (typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null);
    if (!targetToken) {
      return { success: false, error: 'No active guest session token found.' };
    }

    try {
      const formData = new FormData();
      formData.append('file', file);

      const res = await fetch('/api/profile/avatar/upload', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${targetToken}`,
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
   * Get currently stored token
   */
  getStoredToken(): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(STORAGE_KEY);
  },
};
