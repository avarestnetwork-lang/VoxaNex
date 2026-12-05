import type {
  AdminAuditEntry,
  AdminBroadcastItem,
  AdminHealthResponse,
  AdminMemberRecord,
  AdminModeratorRecord,
  AdminOverviewResponse,
  AdminPlatformSettings,
  UserRestrictionRecord,
} from '../types';

export interface AdminApiResult<T = any> {
  ok: boolean;
  status: number;
  unauthorized?: boolean;
  data?: T;
  error?: string;
  migrationRequired?: boolean;
  migrationFile?: string;
  auditRecorded?: boolean;
  partialFailure?: boolean;
  reconciliationRequired?: boolean;
}

async function adminFetch<T>(url: string, init: RequestInit = {}): Promise<AdminApiResult<T>> {
  try {
    const headers = new Headers(init.headers || {});
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
    });
    const payload: any = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        unauthorized: res.status === 401,
        error: payload?.error || (res.status === 401 ? 'Session expired.' : 'Forbidden.'),
        data: payload,
      };
    }
    if (!res.ok || payload?.success === false) {
      return {
        ok: false,
        status: res.status,
        error: payload?.error || `Request failed (${res.status})`,
        migrationRequired: Boolean(payload?.migrationRequired),
        migrationFile: payload?.migrationFile,
        auditRecorded: typeof payload?.auditRecorded === 'boolean' ? payload.auditRecorded : undefined,
        partialFailure: Boolean(payload?.partialFailure),
        reconciliationRequired: Boolean(payload?.reconciliationRequired),
        data: payload,
      };
    }
    return {
      ok: true,
      status: res.status,
      auditRecorded: typeof payload?.auditRecorded === 'boolean' ? payload.auditRecorded : undefined,
      data: payload as T,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'Network error communicating with Admin API.',
    };
  }
}

export const adminControlService = {
  async logout(): Promise<{ ok: boolean; error?: string; auditRecorded?: boolean }> {
    const res = await adminFetch<{ success: boolean }>('/api/admin/logout', { method: 'POST' });
    return { ok: res.ok, error: res.error, auditRecorded: res.auditRecorded };
  },

  async getOverview(): Promise<AdminApiResult<AdminOverviewResponse>> {
    return adminFetch<AdminOverviewResponse>('/api/admin/overview');
  },

  async getHealth(): Promise<AdminApiResult<AdminHealthResponse>> {
    return adminFetch<AdminHealthResponse>('/api/admin/health');
  },

  async listMembers(params: {
    q?: string;
    role?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  } = {}): Promise<
    AdminApiResult<{
      members: AdminMemberRecord[];
      pagination: { total: number; page: number; pageSize: number; totalPages: number };
      authEmailsAvailable: boolean;
      schemaExtended: boolean;
    }>
  > {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.role && params.role !== 'all') sp.set('role', params.role);
    if (params.status && params.status !== 'all') sp.set('status', params.status);
    if (params.page) sp.set('page', String(params.page));
    if (params.pageSize) sp.set('pageSize', String(params.pageSize));
    const qs = sp.toString();
    return adminFetch(`/api/admin/members${qs ? `?${qs}` : ''}`);
  },

  async createMember(payload: { email: string; nickname: string; bio?: string }): Promise<
    AdminApiResult<{ member: AdminMemberRecord; message?: string }>
  > {
    return adminFetch('/api/admin/members', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getMemberDetail(userId: string): Promise<
    AdminApiResult<{
      member: AdminMemberRecord;
      restrictionsHistory: UserRestrictionRecord[];
      auditHistory: AdminAuditEntry[];
    }>
  > {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}`);
  },

  async updateMemberProfile(
    userId: string,
    payload: Partial<{
      nickname: string;
      bio: string;
      avatar: string;
      safeFilterEnabled: boolean;
      notificationSounds: boolean;
      audioCallEnabled: boolean;
      videoCallEnabled: boolean;
      onlineVisibility: 'online' | 'away' | 'stealth_invisible';
      allowDiscoverability: boolean;
      allowDirectMessages: 'everyone' | 'connections_only' | 'nobody';
      is18Verified: boolean;
    }>
  ): Promise<AdminApiResult<{ member: AdminMemberRecord }>> {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deactivateMember(userId: string, reason: string): Promise<AdminApiResult<{ status: string; message?: string }>> {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}/deactivate`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async restoreMember(userId: string, reason?: string): Promise<AdminApiResult<{ status: string }>> {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason || 'Restored by Administrator' }),
    });
  },

  async banMember(
    userId: string,
    payload: {
      type: 'suspended_24h' | 'suspended_7d' | 'suspended_30d' | 'banned_permanent' | 'temporary' | 'muted';
      scope?: 'all' | 'rooms' | 'direct_messages' | 'matching' | 'calls';
      reason: string;
      expiresAt?: string;
      durationDays?: number;
    }
  ): Promise<AdminApiResult<{ restriction?: UserRestrictionRecord }>> {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}/ban`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async unbanMember(userId: string, reason?: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/members/${encodeURIComponent(userId)}/unban`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason || 'Restriction lifted by Administrator' }),
    });
  },

  async listModerators(): Promise<
    AdminApiResult<{ moderators: AdminModeratorRecord[]; schemaReady: boolean }>
  > {
    return adminFetch('/api/admin/moderators');
  },

  async assignModerator(payload: {
    userId: string;
    roomId: string;
    gender: 'male' | 'female' | 'other';
  }): Promise<AdminApiResult<{ moderator: AdminModeratorRecord }>> {
    return adminFetch('/api/admin/moderators', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async suspendModerator(idOrUserId: string, reason: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/moderators/${encodeURIComponent(idOrUserId)}/suspend`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async restoreModerator(idOrUserId: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/moderators/${encodeURIComponent(idOrUserId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async revokeModerator(idOrUserId: string, reason?: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/moderators/${encodeURIComponent(idOrUserId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason || 'Revoked by Administrator' }),
    });
  },

  async getModeratorActivity(userId: string): Promise<
    AdminApiResult<{ auditLogs: AdminAuditEntry[]; reviewedReportsCount: number }>
  > {
    return adminFetch(`/api/admin/moderators/${encodeURIComponent(userId)}/activity`);
  },

  async listSuperUsers(): Promise<
    AdminApiResult<{
      superUsers: AdminMemberRecord[];
      history: AdminAuditEntry[];
      migrationRequired: boolean;
      migrationFile?: string;
    }>
  > {
    return adminFetch('/api/admin/super-users');
  },

  async promoteSuperUser(userId: string, reason: string): Promise<
    AdminApiResult<{ superUser: AdminMemberRecord }>
  > {
    return adminFetch('/api/admin/super-users/promote', {
      method: 'POST',
      body: JSON.stringify({ userId, reason }),
    });
  },

  async downgradeSuperUser(userId: string, reason: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/super-users/${encodeURIComponent(userId)}/downgrade`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async listBroadcasts(activeOnly = false): Promise<
    AdminApiResult<{ broadcasts: AdminBroadcastItem[]; tableMissing?: boolean }>
  > {
    return adminFetch(`/api/admin/broadcasts${activeOnly ? '?activeOnly=true' : ''}`);
  },

  async endBroadcast(broadcastId: string, reason: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/broadcasts/${encodeURIComponent(broadcastId)}/end`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async queryAuditLogs(params: {
    action?: string;
    actor?: string;
    targetType?: string;
    limit?: number;
  } = {}): Promise<AdminApiResult<{ auditLogs: AdminAuditEntry[] }>> {
    const sp = new URLSearchParams();
    if (params.action && params.action !== 'all') sp.set('action', params.action);
    if (params.actor) sp.set('actor', params.actor);
    if (params.targetType && params.targetType !== 'all') sp.set('targetType', params.targetType);
    if (params.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return adminFetch(`/api/admin/audit-logs${qs ? `?${qs}` : ''}`);
  },

  async getSettings(): Promise<AdminApiResult<{ settings: AdminPlatformSettings }>> {
    return adminFetch('/api/admin/settings');
  },

  async updateSettings(settings: Partial<AdminPlatformSettings>): Promise<
    AdminApiResult<{ settings: AdminPlatformSettings }>
  > {
    return adminFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify(settings),
    });
  },

  async listVideos(status: string = 'all'): Promise<
    AdminApiResult<{ videos: Array<any>; r2Configured: boolean }>
  > {
    const qs = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
    return adminFetch(`/api/admin/videos${qs}`);
  },

  async approveVideo(videoId: string, payload?: { reason?: string; isFeatured?: boolean; isTrending?: boolean }): Promise<AdminApiResult<{ video: any }>> {
    return adminFetch(`/api/admin/videos/${encodeURIComponent(videoId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  },

  async rejectVideo(videoId: string, reason: string): Promise<AdminApiResult<{ video: any }>> {
    return adminFetch(`/api/admin/videos/${encodeURIComponent(videoId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async takedownVideo(videoId: string, reason: string, deleteObject: boolean = false): Promise<AdminApiResult<{ video: any; r2Deleted?: boolean }>> {
    return adminFetch(`/api/admin/videos/${encodeURIComponent(videoId)}/takedown`, {
      method: 'POST',
      body: JSON.stringify({ reason, deleteObject }),
    });
  },

  async updateVideo(
    videoId: string,
    payload: {
      isFeatured?: boolean;
      isTrending?: boolean;
      isShort?: boolean;
      visibility?: string;
      status?: 'pending_review' | 'published' | 'rejected' | 'takedown';
      categorySlug?: string;
      title?: string;
      description?: string;
      tags?: string[];
      seoTitle?: string;
      seoMetaDescription?: string;
    }
  ): Promise<AdminApiResult<{ video: any }>> {
    return adminFetch(`/api/admin/videos/${encodeURIComponent(videoId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async listVideoReports(): Promise<AdminApiResult<{ reports: Array<any> }>> {
    return adminFetch('/api/admin/videos/reports');
  },

  async resolveVideoReport(reportId: string, status: 'resolved' | 'dismissed', notes?: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/videos/reports/${encodeURIComponent(reportId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ status, notes: notes || '' }),
    });
  },

  async getVideoAdSettings(): Promise<AdminApiResult<{ settings: any }>> {
    return adminFetch('/api/admin/videos/ad-settings');
  },

  async updateVideoAdSettings(settings: any): Promise<AdminApiResult<{ settings: any }>> {
    return adminFetch('/api/admin/videos/ad-settings', {
      method: 'POST',
      body: JSON.stringify(settings),
    });
  },

  async getVideoPlatformSettings(): Promise<AdminApiResult<{ settings: any; schemaReady?: boolean }>> {
    return adminFetch('/api/admin/videos/platform-settings');
  },

  async updateVideoPlatformSettings(settings: Record<string, any>): Promise<AdminApiResult<{ settings: any }>> {
    return adminFetch('/api/admin/videos/platform-settings', {
      method: 'POST',
      body: JSON.stringify(settings),
    });
  },

  async listVideoCategories(): Promise<AdminApiResult<{ categories: Array<any> }>> {
    return adminFetch('/api/admin/videos/categories');
  },

  async createVideoCategory(payload: {
    slug?: string;
    name: string;
    description?: string;
    sortOrder?: number;
    isActive?: boolean;
  }): Promise<AdminApiResult<{ category: any }>> {
    return adminFetch('/api/admin/videos/categories', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async updateVideoCategory(
    slug: string,
    payload: {
      name?: string;
      description?: string;
      sortOrder?: number;
      isActive?: boolean;
    }
  ): Promise<AdminApiResult<{ category: any }>> {
    return adminFetch(`/api/admin/videos/categories/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async deleteVideoCategory(slug: string, reassignTo: string = 'entertainment'): Promise<AdminApiResult<{ reassignedCount?: number }>> {
    return adminFetch(`/api/admin/videos/categories/${encodeURIComponent(slug)}?reassignTo=${encodeURIComponent(reassignTo)}`, {
      method: 'DELETE',
    });
  },

  async listVideoTags(): Promise<AdminApiResult<{ tags: Array<any> }>> {
    return adminFetch('/api/admin/videos/tags');
  },

  async createVideoTag(payload: { slug?: string; name: string }): Promise<AdminApiResult<{ tag: any }>> {
    return adminFetch('/api/admin/videos/tags', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async deleteVideoTag(slug: string): Promise<AdminApiResult> {
    return adminFetch(`/api/admin/videos/tags/${encodeURIComponent(slug)}`, {
      method: 'DELETE',
    });
  },
};
