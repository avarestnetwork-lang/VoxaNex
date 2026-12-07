import {
  SafetyReport,
  AgeAssuranceConfig,
  AgeAssuranceRecord,
  UserRestrictionRecord,
  ModerationAppeal,
  ModerationAuditLog,
  UserConnection,
  BlockedUserEntry,
  ReportCategory,
  ReportTargetType,
  ParticipantProfilePreview,
} from '../types';
import { authService } from './authService';
import { getAuthToken } from './messagingService';

class SafetyService {
  /**
   * Submit an actionable safety report
   */
  async submitReport(params: {
    targetType: ReportTargetType;
    targetId: string;
    reportedTarget: string;
    reportedUserId?: string;
    reporterId?: string;
    reporterNickname?: string;
    category: ReportCategory;
    reasonText: string;
    evidenceSnapshot?: any;
  }): Promise<{ success: boolean; reportId?: string; error?: string }> {
    try {
      const res = await fetch('/api/safety/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await res.json()) as { success: boolean; reportId?: string; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error submitting report' };
    }
  }

  /**
   * Check status of a submitted report
   */
  async checkReportStatus(reportId: string, reporterId?: string): Promise<{ success: boolean; report?: any; error?: string }> {
    try {
      const url = `/api/safety/report/${reportId}${reporterId ? `?reporterId=${encodeURIComponent(reporterId)}` : ''}`;
      const res = await fetch(url);
      return (await res.json()) as { success: boolean; report?: any; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Age assurance: fetch config and legal notices
   */
  async getAgeAssuranceConfig(): Promise<{ success: boolean; config: AgeAssuranceConfig }> {
    try {
      const res = await fetch('/api/safety/age-assurance/config');
      return (await res.json()) as { success: boolean; config: AgeAssuranceConfig };
    } catch {
      return {
        success: false,
        config: {
          minimumAge: 18,
          selfDeclarationAllowed: true,
          thirdPartyProvider: 'local_declaration_only',
          strictEnforcement: true,
          disclaimerVersion: 'v2.0-fallback',
          bangladeshLawsAcknowledged: true,
          internationalCompliance: {
            ukOnlineSafetyAct: true,
            avmsdCompliant: true,
            coppaStrict: true,
          },
        },
      };
    }
  }

  /**
   * Check user age verification record and adult room eligibility
   */
  async checkAgeStatus(userId: string): Promise<{ success: boolean; record?: AgeAssuranceRecord; eligibility?: { eligible: boolean; reason?: string } }> {
    try {
      const res = await fetch(`/api/safety/age-assurance/status?userId=${encodeURIComponent(userId)}`);
      return (await res.json()) as { success: boolean; record?: AgeAssuranceRecord; eligibility?: { eligible: boolean; reason?: string } };
    } catch {
      return { success: false };
    }
  }

  /**
   * Submit age self-declaration
   */
  async submitAgeDeclaration(userId: string, birthYear: number, consentAffirmed: boolean): Promise<{ success: boolean; record?: AgeAssuranceRecord; error?: string }> {
    try {
      const res = await fetch('/api/safety/age-assurance/declare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, birthYear, consentAffirmed }),
      });
      return (await res.json()) as { success: boolean; record?: AgeAssuranceRecord; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Initiate sandbox third-party age verification session (Persona / Yoti / Veriff)
   */
  async startProviderVerification(userId: string, provider: string): Promise<{ success: boolean; sessionId?: string; redirectUrl?: string; error?: string }> {
    try {
      const res = await fetch('/api/safety/age-assurance/provider/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, provider }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || 'Third-party age verification provider is currently unavailable.',
        };
      }
      return data as { success: boolean; sessionId?: string; redirectUrl?: string; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error initiating provider verification' };
    }
  }

  /**
   * Complete third-party verification session
   */
  async completeProviderVerification(params: {
    userId: string;
    provider: string;
    sessionId: string;
    isAdultConfirmed: boolean;
    referenceProofToken: string;
  }): Promise<{ success: boolean; record?: AgeAssuranceRecord; error?: string }> {
    try {
      const res = await fetch('/api/safety/age-assurance/provider/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await res.json()) as { success: boolean; record?: AgeAssuranceRecord; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Revoke age verification (Moderator/Admin)
   */
  async revokeAgeVerification(userId: string, reason: string, role = 'admin'): Promise<boolean> {
    try {
      const res = await fetch('/api/admin/age-assurance/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-role': role },
        body: JSON.stringify({ userId, reason }),
      });
      const data = (await res.json()) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  /**
   * Block / Unblock user
   */
  async toggleBlockUser(params: {
    blockerId: string;
    targetId: string;
    targetNickname?: string;
    targetAvatar?: string;
    blocked: boolean;
    reason?: string;
  }): Promise<boolean> {
    try {
      const res = await fetch('/api/moderation/block', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      const data = (await res.json()) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  /**
   * Get blocked users list
   */
  async getBlockedUsers(userId: string): Promise<BlockedUserEntry[]> {
    try {
      const res = await fetch(`/api/moderation/blocks?userId=${encodeURIComponent(userId)}`);
      const data = (await res.json()) as { blockedUsers?: BlockedUserEntry[] };
      return data.blockedUsers || [];
    } catch {
      return [];
    }
  }

  /**
   * Check restriction status for a user
   */
  async checkRestriction(userId: string): Promise<{ isRestricted: boolean; restriction?: UserRestrictionRecord }> {
    try {
      const res = await fetch(`/api/moderation/status?userId=${encodeURIComponent(userId)}`);
      return (await res.json()) as { isRestricted: boolean; restriction?: UserRestrictionRecord };
    } catch {
      return { isRestricted: false };
    }
  }

  /**
   * Submit moderation appeal
   */
  async submitAppeal(userId: string, userNickname: string, statement: string): Promise<{ success: boolean; appeal?: ModerationAppeal; error?: string }> {
    try {
      const res = await fetch('/api/appeals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, userNickname, statement }),
      });
      return (await res.json()) as { success: boolean; appeal?: ModerationAppeal; error?: string };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * User connections (friends) — authenticated member endpoints
   */
  async getConnectionsDetailed(): Promise<{
    success: boolean;
    connections: UserConnection[];
    accepted?: UserConnection[];
    incoming?: UserConnection[];
    sent?: UserConnection[];
    error?: string;
    status?: number;
  }> {
    try {
      const token = await getAuthToken({ isGuest: false });
      if (!token) {
        return {
          success: false,
          connections: [],
          error: 'Authentication required to load friend connections.',
          status: 401,
        };
      }
      const res = await fetch('/api/connections', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        connections?: UserConnection[];
        accepted?: UserConnection[];
        incoming?: UserConnection[];
        sent?: UserConnection[];
        error?: string;
      } | null;

      if (!res.ok || !data?.success) {
        return {
          success: false,
          connections: [],
          error: data?.error || `Unable to load connections (HTTP ${res.status}).`,
          status: res.status,
        };
      }

      return {
        success: true,
        connections: Array.isArray(data.connections) ? data.connections : [],
        accepted: Array.isArray(data.accepted) ? data.accepted : undefined,
        incoming: Array.isArray(data.incoming) ? data.incoming : undefined,
        sent: Array.isArray(data.sent) ? data.sent : undefined,
        status: res.status,
      };
    } catch (err: any) {
      return {
        success: false,
        connections: [],
        error: err?.message || 'Network error loading connections.',
      };
    }
  }

  async getConnections(_userId?: string): Promise<UserConnection[]> {
    const res = await this.getConnectionsDetailed();
    return res.success ? res.connections : [];
  }

  async sendConnectionRequest(params: {
    requesterId?: string;
    requesterNickname?: string;
    requesterAvatar?: string;
    recipientId: string;
    recipientNickname?: string;
    recipientAvatar?: string;
  }): Promise<{ success: boolean; connection?: UserConnection; error?: string; status?: number }> {
    try {
      const token = await getAuthToken({ isGuest: false });
      if (!token) {
        return {
          success: false,
          error: 'Please login or register to send friend requests.',
          status: 401,
        };
      }
      const res = await fetch('/api/connections/request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          recipientId: params.recipientId,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        connection?: UserConnection;
        error?: string;
      } | null;

      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || `Failed to send friend request (HTTP ${res.status}).`,
          status: res.status,
        };
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('vx:connections-updated'));
      }

      return {
        success: true,
        connection: data.connection,
        status: res.status,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error sending friend request.',
      };
    }
  }

  async respondConnectionDetailed(
    connectionId: string,
    accept: boolean
  ): Promise<{ success: boolean; connection?: UserConnection; error?: string; status?: number }> {
    try {
      const token = await getAuthToken({ isGuest: false });
      if (!token) {
        return {
          success: false,
          error: 'Authentication required to respond to friend requests.',
          status: 401,
        };
      }
      const res = await fetch(`/api/connections/${encodeURIComponent(connectionId)}/respond`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ accept }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        connection?: UserConnection;
        error?: string;
      } | null;

      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || `Unable to respond to friend request (HTTP ${res.status}).`,
          status: res.status,
        };
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('vx:connections-updated'));
      }

      return {
        success: true,
        connection: data.connection,
        status: res.status,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error responding to friend request.',
      };
    }
  }

  async respondConnection(connectionId: string, _recipientId: string, accept: boolean): Promise<boolean> {
    const res = await this.respondConnectionDetailed(connectionId, accept);
    return Boolean(res.success);
  }

  async cancelOrRemoveConnection(
    connectionId: string
  ): Promise<{ success: boolean; removedId?: string; error?: string; status?: number }> {
    try {
      const token = await getAuthToken({ isGuest: false });
      if (!token) {
        return {
          success: false,
          error: 'Authentication required to update friend connection.',
          status: 401,
        };
      }
      const res = await fetch(`/api/connections/${encodeURIComponent(connectionId)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        removedId?: string;
        error?: string;
      } | null;

      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || `Unable to remove connection (HTTP ${res.status}).`,
          status: res.status,
        };
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('vx:connections-updated'));
      }

      return {
        success: true,
        removedId: data.removedId || connectionId,
        status: res.status,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error removing friend connection.',
      };
    }
  }

  async getParticipantProfilePreview(
    targetUserId: string
  ): Promise<{ success: boolean; profile?: ParticipantProfilePreview; error?: string }> {
    try {
      const token = await getAuthToken();
      if (!token) {
        return { success: false, error: 'Active session required.' };
      }
      const res = await fetch(`/api/profiles/${encodeURIComponent(targetUserId)}/preview`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        profile?: ParticipantProfilePreview;
        error?: string;
      } | null;

      if (!res.ok || !data?.success || !data.profile) {
        return {
          success: false,
          error: data?.error || `Profile unavailable (HTTP ${res.status}).`,
        };
      }

      return { success: true, profile: data.profile };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error loading participant profile.',
      };
    }
  }

  /**
   * Privacy Data Export (JSON download)
   */
  async exportUserData(userId: string): Promise<any> {
    const supabase = (await import('../lib/supabaseClient')).getSupabaseClient();
    if (!supabase) return null;

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData?.session?.access_token;

      if (!token) {
        console.warn('[safetyService] Data export failed: No active member session found.');
        return null;
      }

      const res = await fetch(`/api/auth/data-export?userId=${encodeURIComponent(userId)}`, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      if (!res.ok) {
        console.error(`[safetyService] Data export request failed (HTTP ${res.status}).`);
        return null;
      }

      const data = (await res.json()) as { export?: any };
      return data.export;
    } catch (err) {
      console.error('[safetyService] Unexpected error during data export request:', err);
      return null;
    }
  }

  /**
   * Account Deletion Purge (Delegated to canonical authService flow)
   */
  async deleteAccount(_userId?: string): Promise<{ success: boolean; message: string }> {
    return authService.requestAccountDeletion();
  }

  /**
   * Admin / Moderator Console Functions
   */
  async fetchAdminReports(_role = 'admin'): Promise<SafetyReport[]> {
    try {
      const res = await fetch('/api/admin/reports', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => ({}))) as { reports?: SafetyReport[] };
      return data.reports || [];
    } catch {
      return [];
    }
  }

  async updateAdminReportStatus(
    reportId: string,
    status: SafetyReport['status'],
    actionTaken?: SafetyReport['actionTaken'],
    moderatorNotes?: string,
    _role = 'admin'
  ): Promise<boolean> {
    try {
      const res = await fetch(`/api/admin/reports/${encodeURIComponent(reportId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, actionTaken, moderatorNotes }),
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  async fetchAdminRestrictions(_role = 'admin'): Promise<UserRestrictionRecord[]> {
    try {
      const res = await fetch('/api/admin/restrictions', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => ({}))) as { restrictions?: UserRestrictionRecord[] };
      return data.restrictions || [];
    } catch {
      return [];
    }
  }

  async imposeRestriction(params: {
    userId: string;
    userNickname: string;
    type: UserRestrictionRecord['type'];
    scope?: UserRestrictionRecord['scope'];
    reason: string;
    role?: string;
  }): Promise<{ success: boolean; restriction?: UserRestrictionRecord; error?: string }> {
    try {
      const res = await fetch('/api/admin/restrictions', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await res.json().catch(() => ({ success: false, error: 'Failed to impose restriction' }))) as {
        success: boolean;
        restriction?: UserRestrictionRecord;
        error?: string;
      };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  async liftRestriction(userId: string, reason: string, _role = 'admin'): Promise<boolean> {
    try {
      const res = await fetch(`/api/admin/restrictions/${encodeURIComponent(userId)}/lift`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  async fetchAdminAppeals(_role = 'admin'): Promise<ModerationAppeal[]> {
    try {
      const res = await fetch('/api/admin/appeals', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => ({}))) as { appeals?: ModerationAppeal[] };
      return data.appeals || [];
    } catch {
      return [];
    }
  }

  async reviewAppeal(appealId: string, status: 'accepted' | 'rejected', notes?: string, _role = 'admin'): Promise<boolean> {
    try {
      const res = await fetch(`/api/admin/appeals/${encodeURIComponent(appealId)}/review`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, notes }),
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  async fetchAuditLogs(_role = 'admin'): Promise<ModerationAuditLog[]> {
    try {
      const res = await fetch('/api/admin/audit-logs', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => ({}))) as {
        auditLogs?: ModerationAuditLog[];
        logs?: ModerationAuditLog[];
      };
      return data.auditLogs || data.logs || [];
    } catch {
      return [];
    }
  }
}

export const safetyService = new SafetyService();
