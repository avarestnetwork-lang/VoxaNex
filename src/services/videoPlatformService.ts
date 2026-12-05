import { getAuthToken } from './messagingService';
import type {
  VideoAdSettings,
  VideoCategory,
  VideoComment,
  VideoEngagementSummary,
  VideoItem,
  VideoPlatformSettings,
  VideoTag,
} from '../types';

export interface VideoCreatorSummary {
  nickname: string;
  videoCount: number;
  totalViews: number;
  latestVideoAt: string;
  avatar?: string;
}

export interface VideoServiceResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
}

async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<VideoServiceResult<T>> {
  try {
    const res = await fetch(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const payload: any = await res.json().catch(() => ({}));
    if (!res.ok || payload?.success === false) {
      return {
        ok: false,
        status: res.status,
        code: typeof payload?.code === 'string' ? payload.code : undefined,
        error: payload?.error || `Request failed (${res.status})`,
      };
    }
    return { ok: true, status: res.status, data: payload as T };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'Unable to reach video platform service.',
    };
  }
}

export const videoPlatformService = {
  async listPublishedVideos(params: {
    category?: string;
    q?: string;
    tag?: string;
    shorts?: boolean;
    sort?: 'latest' | 'newest' | 'popular' | 'top_rated' | 'trending' | 'featured';
    creator?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<VideoServiceResult<{ videos: VideoItem[]; pagination?: { limit: number; offset: number; count: number } }>> {
    const sp = new URLSearchParams();
    if (params.category && params.category !== 'all') sp.set('category', params.category);
    if (params.q) sp.set('q', params.q);
    if (params.tag) sp.set('tag', params.tag);
    if (params.shorts) sp.set('shorts', 'true');
    if (params.sort) sp.set('sort', params.sort);
    if (params.creator) sp.set('creator', params.creator);
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    if (params.offset !== undefined) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return fetchJson(`/api/videos${qs ? `?${qs}` : ''}`);
  },

  async listCategories(): Promise<VideoServiceResult<{ categories: VideoCategory[] }>> {
    return fetchJson('/api/videos/categories');
  },

  async listTags(): Promise<VideoServiceResult<{ tags: VideoTag[] }>> {
    return fetchJson('/api/videos/tags');
  },

  async listCreators(): Promise<VideoServiceResult<{ creators: VideoCreatorSummary[] }>> {
    return fetchJson('/api/videos/creators');
  },

  async getPlatformSettings(): Promise<VideoServiceResult<{ settings: VideoPlatformSettings }>> {
    return fetchJson('/api/videos/settings');
  },

  async getVideoById(videoId: string): Promise<VideoServiceResult<{ video: VideoItem & { playbackExpiresAt?: string } }>> {
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}`);
  },

  async recordView(videoId: string): Promise<void> {
    await fetch(`/api/videos/${encodeURIComponent(videoId)}/view`, {
      method: 'POST',
      credentials: 'same-origin',
    }).catch(() => {});
  },

  async getAdSettings(): Promise<VideoServiceResult<{ settings: VideoAdSettings & { maxUploadSizeMb?: number; maxVideoDurationSeconds?: number } }>> {
    return fetchJson('/api/videos/ad-settings');
  },

  async getEngagement(videoId: string): Promise<VideoServiceResult<{ engagement: VideoEngagementSummary }>> {
    const token = await getAuthToken().catch(() => null);
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}/engagement`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },

  async toggleReaction(
    videoId: string,
    reaction: 'like' | 'dislike'
  ): Promise<VideoServiceResult<{ viewerReaction: 'like' | 'dislike' | null; likesCount: number; dislikesCount: number; unavailableReason?: string }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to react to videos.',
      };
    }
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}/reaction`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ reaction }),
    });
  },

  async toggleFavorite(videoId: string): Promise<VideoServiceResult<{ viewerFavorited: boolean; unavailableReason?: string }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to save favorites.',
      };
    }
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}/favorite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
  },

  async listComments(
    videoId: string,
    limit = 30
  ): Promise<VideoServiceResult<{ comments: VideoComment[]; commentsCount?: number; schemaReady?: boolean; message?: string }>> {
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}/comments?limit=${limit}`);
  },

  async addComment(
    videoId: string,
    body: string
  ): Promise<VideoServiceResult<{ comment: VideoComment; commentsCount: number }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to post a comment.',
      };
    }
    return fetchJson(`/api/videos/${encodeURIComponent(videoId)}/comments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ body }),
    });
  },

  async toggleCreatorSubscribe(
    creatorNickname: string
  ): Promise<VideoServiceResult<{ subscribed: boolean; subscribersCount: number; unavailableReason?: string }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to follow creators.',
      };
    }
    return fetchJson(`/api/videos/creator/${encodeURIComponent(creatorNickname)}/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
  },

  async listMyUploads(): Promise<VideoServiceResult<{ videos: Array<VideoItem & { moderationReason?: string }> }>> {
    const token = await getAuthToken();
    if (!token) {
      return { ok: false, status: 401, error: 'Authentication required.' };
    }
    return fetchJson('/api/videos/my-uploads', {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  async submitReport(params: {
    videoId: string;
    reason: string;
    details?: string;
  }): Promise<VideoServiceResult<{ message?: string; reportId?: string }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to submit a video report.',
      };
    }
    return fetchJson(`/api/videos/${encodeURIComponent(params.videoId)}/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        reason: params.reason,
        details: params.details || '',
      }),
    });
  },

  async uploadVideo(params: {
    file: File;
    thumbnailFile?: File | Blob | null;
    title: string;
    description: string;
    categorySlug: string;
    tags?: string[];
    isShort?: boolean;
    visibility: 'public' | 'unlisted';
    durationSeconds: number;
    uploaderAttestationAccepted: boolean;
    onProgress?: (percent: number) => void;
  }): Promise<VideoServiceResult<{ video: VideoItem; message?: string }>> {
    const token = await getAuthToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'Please sign in or enter as an 18+ confirmed guest to upload videos.',
      };
    }

    const formData = new FormData();
    formData.append('file', params.file, params.file.name);
    if (params.thumbnailFile) {
      formData.append('thumbnail', params.thumbnailFile, 'thumbnail.jpg');
    }
    formData.append('title', params.title.trim());
    formData.append('description', params.description.trim());
    formData.append('categorySlug', params.categorySlug);
    if (Array.isArray(params.tags) && params.tags.length > 0) {
      formData.append('tags', JSON.stringify(params.tags));
    }
    if (params.isShort !== undefined) {
      formData.append('isShort', String(Boolean(params.isShort)));
    }
    formData.append('visibility', params.visibility);
    formData.append('durationSeconds', String(Math.max(0, Math.round(params.durationSeconds))));
    formData.append('uploaderAttestationAccepted', String(Boolean(params.uploaderAttestationAccepted)));

    return new Promise((resolve) => {
      if (typeof XMLHttpRequest === 'undefined') {
        fetch('/api/videos/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: formData,
          credentials: 'same-origin',
        })
          .then(async (res) => {
            const payload: any = await res.json().catch(() => ({}));
            if (!res.ok || payload?.success === false) {
              resolve({
                ok: false,
                status: res.status,
                code: payload?.code,
                error: payload?.error || `Upload failed (${res.status})`,
              });
              return;
            }
            resolve({ ok: true, status: res.status, data: payload });
          })
          .catch(() => {
            resolve({ ok: false, status: 0, error: 'Network error uploading video.' });
          });
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/videos/upload', true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
          params.onProgress?.(pct);
        }
      };

      xhr.onload = () => {
        params.onProgress?.(100);
        let payload: any = {};
        try {
          payload = JSON.parse(xhr.responseText || '{}');
        } catch {
          payload = {};
        }
        if (xhr.status >= 200 && xhr.status < 300 && payload?.success !== false) {
          resolve({ ok: true, status: xhr.status, data: payload });
        } else {
          resolve({
            ok: false,
            status: xhr.status,
            code: payload?.code,
            error: payload?.error || `Upload failed (${xhr.status})`,
          });
        }
      };

      xhr.onerror = () => {
        resolve({ ok: false, status: 0, error: 'Network error communicating with upload server.' });
      };

      xhr.send(formData);
    });
  },
};
