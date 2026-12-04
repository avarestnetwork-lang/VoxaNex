import { EXOCLICK_CONFIG } from '../config/adsConfig';
import type { VideoAdSettings, VideoCategory, VideoItem } from '../types';
import {
  buildAuditFailureResponse,
  isMissingRelationOrColumnError,
  recordAdminAuditLog,
  type AdminAuditWriteResult,
} from './adminGovernance';
import { validateMediaBinary } from './mediaValidation';
import {
  createPresignedR2Url,
  deleteVideoObjectFromR2,
  isValidVideoObjectKey,
  putVideoObjectToR2,
  resolveVideoR2Config,
  type VideoR2Binding,
} from './videoR2';

export interface VideoAuthIdentity {
  verifiedUserId: string;
  isGuestCaller: boolean;
  guestSession?: {
    id: string;
    nickname: string;
    avatar: string;
    is18Verified?: boolean;
    ageDeclarationAccepted?: boolean;
    [key: string]: any;
  };
  memberGender?: string;
}

export type VideoStandingScope = 'all' | 'calls' | 'direct_messages' | 'matching' | 'rooms';

export interface VideoWorkerContext {
  baseSupabaseUrl: string;
  supabaseServiceKey: string;
  supabaseAnonKey?: string;
  isDevMode: boolean;
  env: Record<string, any>;
  authenticateRequest: (request: Request, url: URL) => Promise<VideoAuthIdentity | { errorResponse: Response }>;
  enforceActiveAccountStanding: (userId: string, isGuest: boolean, scope: VideoStandingScope) => Promise<Response | null>;
  isAuthorizedForAdultRoom: (authResult: VideoAuthIdentity) => boolean;
  checkAdminCookieOrHeader?: (request: Request) => Promise<string | null>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_VIDEO_UPLOAD_MIMES = new Set(['video/mp4', 'video/webm']);
const ALLOWED_THUMBNAIL_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VISIBILITIES = new Set(['public', 'unlisted', 'private']);
const ALLOWED_REPORT_REASONS = new Set([
  'inappropriate',
  'non_consensual',
  'underage_concern',
  'harassment',
  'copyright',
  'spam',
  'illegal_content',
  'other',
]);
const ALLOWED_AD_EVENT_TYPES = new Set([
  'impression',
  'start',
  'firstQuartile',
  'midpoint',
  'thirdQuartile',
  'complete',
  'skip',
  'error',
  'click',
]);
const ALLOWED_AD_FREQUENCIES = new Set(['every_video', 'once_per_session', 'every_two_videos']);
const ALLOWED_CATEGORY_FALLBACK_SLUGS = new Set([
  'trending',
  'live-streams',
  'deshi-culture',
  'entertainment',
  'lifestyle',
  'gaming',
  'bangla-vlog',
]);

const DEFAULT_WORKER_MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB ceiling
const VIEW_COOLDOWN_MS = 60 * 1000;
const REPORT_COOLDOWN_MS = 30 * 1000;
const UPLOAD_COOLDOWN_MS = 5 * 1000;

const viewDedupCache = new Map<string, number>();
const reportRateCache = new Map<string, number>();
const uploadRateCache = new Map<string, number>();

function videoJson(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function getClientIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

export function isValidVastUrl(rawUrl: unknown, allowHttpLoopback = false): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return false;
  if (/[\u0000-\u001F\u007F\s<>"]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    if (
      allowHttpLoopback &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isLegacyPlaceholderVastUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  const trimmed = url.trim();
  return (
    trimmed.length === 0 ||
    trimmed.includes('ads-vast.php?id=0') ||
    trimmed.includes('idz=0')
  );
}

function getSafeExternalMediaUrl(rawUrl?: string | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    // Never return raw Cloudflare R2 S3 storage URLs stored unauthenticated in DB
    if (parsed.hostname.endsWith('.r2.cloudflarestorage.com')) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

async function supabaseServiceFetch(
  ctx: Pick<VideoWorkerContext, 'baseSupabaseUrl' | 'supabaseServiceKey'>,
  relativePath: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers || {});
  headers.set('Accept', 'application/json');
  headers.set('apikey', ctx.supabaseServiceKey);
  headers.set('Authorization', `Bearer ${ctx.supabaseServiceKey}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${ctx.baseSupabaseUrl}/rest/v1/${relativePath}`, {
    ...init,
    headers,
  });
}

function normalizeAdSettingsRow(row: any, isDevMode: boolean): VideoAdSettings & {
  maxUploadSizeMb: number;
  maxVideoDurationSeconds: number;
  updatedAt?: string;
} {
  const rawVast = typeof row?.vast_url === 'string' ? row.vast_url.trim() : '';
  const resolvedVast =
    !isLegacyPlaceholderVastUrl(rawVast) && isValidVastUrl(rawVast, isDevMode)
      ? rawVast
      : EXOCLICK_CONFIG.inStreamVastUrl;

  return {
    enabled: typeof row?.enabled === 'boolean' ? row.enabled : true,
    vastUrl: resolvedVast,
    preRollEnabled: typeof row?.pre_roll_enabled === 'boolean' ? row.pre_roll_enabled : true,
    midRollEnabled: Boolean(row?.mid_roll_enabled),
    midRollDelaySeconds: Number.isFinite(Number(row?.mid_roll_delay_seconds))
      ? Math.max(15, Math.min(3600, Math.round(Number(row.mid_roll_delay_seconds))))
      : 120,
    postRollEnabled: Boolean(row?.post_roll_enabled),
    skipSeconds: Number.isFinite(Number(row?.skip_seconds))
      ? Math.max(0, Math.min(30, Math.round(Number(row.skip_seconds))))
      : 5,
    frequency: ALLOWED_AD_FREQUENCIES.has(row?.frequency) ? row.frequency : 'every_video',
    maxUploadSizeMb: Number.isFinite(Number(row?.max_upload_size_mb))
      ? Math.max(5, Math.min(100, Math.round(Number(row.max_upload_size_mb))))
      : 100,
    maxVideoDurationSeconds: Number.isFinite(Number(row?.max_video_duration_seconds))
      ? Math.max(30, Math.min(3600, Math.round(Number(row.max_video_duration_seconds))))
      : 1800,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : undefined,
  };
}

async function fetchAdSettingsRow(ctx: VideoWorkerContext): Promise<{
  ok: boolean;
  settings?: ReturnType<typeof normalizeAdSettingsRow>;
  error?: string;
}> {
  if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
    return {
      ok: false,
      error: 'Database bindings are not configured for video platform settings.',
    };
  }
  try {
    const res = await supabaseServiceFetch(
      ctx,
      'video_ad_settings?id=eq.1&select=id,enabled,vast_url,pre_roll_enabled,mid_roll_enabled,mid_roll_delay_seconds,post_roll_enabled,skip_seconds,frequency,max_upload_size_mb,max_video_duration_seconds,updated_at'
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      // Retry without Phase 1.1 optional columns if migration not yet applied
      if (isMissingRelationOrColumnError(res.status, txt, 'max_upload_size_mb')) {
        const legacyRes = await supabaseServiceFetch(
          ctx,
          'video_ad_settings?id=eq.1&select=id,enabled,vast_url,pre_roll_enabled,mid_roll_enabled,mid_roll_delay_seconds,post_roll_enabled,skip_seconds,frequency,updated_at'
        );
        if (legacyRes.ok) {
          const rows: any = await legacyRes.json().catch(() => []);
          const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : {};
          return { ok: true, settings: normalizeAdSettingsRow(row, ctx.isDevMode) };
        }
      }
      return { ok: false, error: `Failed to read video ad settings (HTTP ${res.status}).` };
    }
    const rows: any = await res.json().catch(() => []);
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : {};
    return { ok: true, settings: normalizeAdSettingsRow(row, ctx.isDevMode) };
  } catch {
    return { ok: false, error: 'Network error reading video ad settings.' };
  }
}

async function mapVideoRow(
  row: any,
  options: {
    r2Config?: ReturnType<typeof resolveVideoR2Config>;
    includeSignedPlayback?: boolean;
    includeModerationFields?: boolean;
  } = {}
): Promise<VideoItem & {
  visibility?: string;
  moderationReason?: string;
  moderatedBy?: string;
  moderatedAt?: string;
  playbackExpiresAt?: string;
  mimeType?: string;
  fileSizeBytes?: number;
}> {
  let resolvedThumbUrl = getSafeExternalMediaUrl(row?.thumbnail_url);
  if (
    !resolvedThumbUrl &&
    isValidVideoObjectKey(row?.thumbnail_r2_key) &&
    options.r2Config?.configured
  ) {
    const signedThumb = await createPresignedR2Url({
      config: options.r2Config.config,
      method: 'GET',
      objectKey: row.thumbnail_r2_key,
      expiresInSeconds: 600,
    });
    resolvedThumbUrl = signedThumb.url;
  }

  let playbackUrl = '';
  let playbackExpiresAt: string | undefined;
  if (options.includeSignedPlayback) {
    if (isValidVideoObjectKey(row?.r2_object_key)) {
      if (options.r2Config?.configured) {
        const signedVideo = await createPresignedR2Url({
          config: options.r2Config.config,
          method: 'GET',
          objectKey: row.r2_object_key,
          expiresInSeconds: 300,
          responseContentType: typeof row?.mime_type === 'string' && row.mime_type ? row.mime_type : undefined,
        });
        playbackUrl = signedVideo.url;
        playbackExpiresAt = signedVideo.expiresAt;
      }
    } else {
      playbackUrl = getSafeExternalMediaUrl(row?.video_url);
    }
  }

  const uploaderNickname =
    sanitizeText(
      row?.uploader_nickname ||
        row?.profiles?.nickname ||
        row?.guest_sessions?.nickname ||
        'Community Creator',
      64
    ) || 'Community Creator';

  const uploaderAvatar =
    typeof row?.profiles?.avatar_url === 'string'
      ? row.profiles.avatar_url
      : typeof row?.guest_sessions?.avatar === 'string'
      ? row.guest_sessions.avatar
      : undefined;

  return {
    id: String(row?.id || ''),
    uploaderId: row?.uploader_id ? String(row.uploader_id) : undefined,
    uploaderGuestId: row?.uploader_guest_id ? String(row.uploader_guest_id) : undefined,
    uploaderNickname,
    uploaderAvatar,
    title: String(row?.title || 'Untitled Video'),
    description: String(row?.description || ''),
    categorySlug: String(row?.category_slug || 'entertainment'),
    videoUrl: playbackUrl,
    thumbnailUrl: resolvedThumbUrl,
    durationSeconds: Number(row?.duration_seconds || 0),
    viewCount: Number(row?.view_count || 0),
    status: (row?.status || 'pending_review') as VideoItem['status'],
    isFeatured: Boolean(row?.is_featured),
    isTrending: Boolean(row?.is_trending),
    uploaderAttestationAccepted: Boolean(row?.uploader_attestation_accepted),
    createdAt: String(row?.created_at || new Date().toISOString()),
    publishedAt: row?.published_at ? String(row.published_at) : undefined,
    playbackExpiresAt,
    visibility: row?.visibility ? String(row.visibility) : 'public',
    mimeType: row?.mime_type ? String(row.mime_type) : undefined,
    fileSizeBytes: row?.file_size_bytes !== undefined && row?.file_size_bytes !== null
      ? Number(row.file_size_bytes)
      : undefined,
    ...(options.includeModerationFields
      ? {
          moderationReason: row?.moderation_reason ? String(row.moderation_reason) : undefined,
          moderatedBy: row?.moderated_by ? String(row.moderated_by) : undefined,
          moderatedAt: row?.moderated_at ? String(row.moderated_at) : undefined,
        }
      : {}),
  };
}

function getVideoDbMissingResponse(): Response {
  return videoJson(
    {
      success: false,
      code: 'VIDEO_DB_UNCONFIGURED',
      error: 'Service Unavailable: Database bindings are not configured for Video Platform.',
    },
    503
  );
}

const PUBLIC_VIDEO_SELECT =
  'id,uploader_id,uploader_guest_id,uploader_nickname,title,description,category_slug,thumbnail_url,thumbnail_r2_key,duration_seconds,view_count,status,visibility,is_featured,is_trending,created_at,published_at';

const DETAIL_VIDEO_SELECT =
  'id,uploader_id,uploader_guest_id,uploader_nickname,title,description,category_slug,video_url,r2_object_key,thumbnail_url,thumbnail_r2_key,mime_type,file_size_bytes,duration_seconds,view_count,status,visibility,is_featured,is_trending,uploader_attestation_accepted,created_at,published_at,moderation_reason,moderated_by,moderated_at';

const LEGACY_VIDEO_SELECT =
  'id,uploader_id,uploader_guest_id,title,description,category_slug,video_url,thumbnail_url,duration_seconds,view_count,status,is_featured,is_trending,uploader_attestation_accepted,created_at,published_at';

export async function handlePublicVideoPlatformRoute(
  request: Request,
  url: URL,
  ctx: VideoWorkerContext
): Promise<Response | null> {
  const path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (path !== '/api/videos' && !path.startsWith('/api/videos/')) {
    return null;
  }

  // 1. GET /api/videos/categories
  if (path === '/api/videos/categories' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    try {
      const res = await supabaseServiceFetch(
        ctx,
        'video_categories?select=slug,name,description,icon&order=slug.asc'
      );
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load video categories.' }, 502);
      }
      const rows: any = await res.json().catch(() => []);
      const categories: VideoCategory[] = Array.isArray(rows)
        ? rows.map((r) => ({
            slug: String(r.slug),
            name: typeof r.name === 'object' && r.name ? r.name : { en: String(r.slug), bn: String(r.slug) },
            description:
              typeof r.description === 'object' && r.description
                ? r.description
                : { en: '', bn: '' },
            icon: typeof r.icon === 'string' ? r.icon : '🎬',
          }))
        : [];
      return videoJson({ success: true, categories });
    } catch {
      return videoJson({ success: false, error: 'Unable to reach video categories store.' }, 502);
    }
  }

  // 2. GET /api/videos/creators
  if (path === '/api/videos/creators' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    try {
      let res = await supabaseServiceFetch(
        ctx,
        'videos?status=eq.published&visibility=eq.public&select=uploader_id,uploader_guest_id,uploader_nickname,view_count,created_at&order=view_count.desc&limit=200'
      );
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (isMissingRelationOrColumnError(res.status, errTxt, 'uploader_nickname') || isMissingRelationOrColumnError(res.status, errTxt, 'visibility')) {
          res = await supabaseServiceFetch(
            ctx,
            'videos?status=eq.published&select=uploader_id,uploader_guest_id,view_count,created_at&order=view_count.desc&limit=200'
          );
        }
      }
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load creators.' }, 502);
      }
      const rows: any = await res.json().catch(() => []);
      const creatorMap = new Map<
        string,
        { nickname: string; videoCount: number; totalViews: number; latestVideoAt: string }
      >();
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const nickname = sanitizeText(r?.uploader_nickname || 'Community Creator', 64);
          const key = nickname.toLowerCase();
          const prev = creatorMap.get(key);
          const views = Number(r?.view_count || 0);
          const created = String(r?.created_at || '');
          if (!prev) {
            creatorMap.set(key, {
              nickname,
              videoCount: 1,
              totalViews: views,
              latestVideoAt: created,
            });
          } else {
            prev.videoCount += 1;
            prev.totalViews += views;
            if (created > prev.latestVideoAt) prev.latestVideoAt = created;
          }
        }
      }
      const creators = Array.from(creatorMap.values())
        .sort((a, b) => b.totalViews - a.totalViews || b.videoCount - a.videoCount)
        .slice(0, 20);
      return videoJson({ success: true, creators });
    } catch {
      return videoJson({ success: false, error: 'Network error fetching creators.' }, 502);
    }
  }

  // 3. GET /api/videos/ad-settings
  if (path === '/api/videos/ad-settings' && request.method === 'GET') {
    const result = await fetchAdSettingsRow(ctx);
    if (!result.ok || !result.settings) {
      return videoJson(
        {
          success: false,
          error: result.error || 'Video ad configuration unavailable.',
        },
        503
      );
    }
    const { enabled, vastUrl, preRollEnabled, midRollEnabled, midRollDelaySeconds, postRollEnabled, skipSeconds, frequency, maxUploadSizeMb, maxVideoDurationSeconds } = result.settings;
    return videoJson({
      success: true,
      settings: {
        enabled,
        vastUrl,
        preRollEnabled,
        midRollEnabled,
        midRollDelaySeconds,
        postRollEnabled,
        skipSeconds,
        frequency,
        maxUploadSizeMb,
        maxVideoDurationSeconds,
      },
    });
  }

  // 4. POST /api/videos/ad-events
  if (path === '/api/videos/ad-events' && request.method === 'POST') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    const body: any = await request.json().catch(() => null);
    const eventType = typeof body?.eventType === 'string' ? body.eventType.trim() : '';
    const videoId = typeof body?.videoId === 'string' && UUID_REGEX.test(body.videoId.trim())
      ? body.videoId.trim()
      : null;
    if (!ALLOWED_AD_EVENT_TYPES.has(eventType)) {
      return videoJson({ success: false, error: 'Invalid ad event type.' }, 400);
    }

    let verifiedUserId: string | null = null;
    if (request.headers.get('Authorization')?.startsWith('Bearer ')) {
      const authRes = await ctx.authenticateRequest(request, url);
      if (!('errorResponse' in authRes) && !authRes.isGuestCaller && UUID_REGEX.test(authRes.verifiedUserId)) {
        verifiedUserId = authRes.verifiedUserId;
      }
    }

    try {
      const insertRes = await supabaseServiceFetch(ctx, 'video_ad_events', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          video_id: videoId,
          event_type: eventType,
          user_id: verifiedUserId,
        }),
      });
      if (!insertRes.ok) {
        return videoJson({ success: false, error: 'Failed to persist ad event.' }, 502);
      }
      return videoJson({ success: true }, 201);
    } catch {
      return videoJson({ success: false, error: 'Network error persisting ad event.' }, 502);
    }
  }

  // 5. GET /api/videos/my-uploads
  if (path === '/api/videos/my-uploads' && request.method === 'GET') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) {
      return authRes.errorResponse;
    }
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    const filterCol = authRes.isGuestCaller ? 'uploader_guest_id' : 'uploader_id';
    const r2Config = resolveVideoR2Config(ctx.env);
    try {
      let res = await supabaseServiceFetch(
        ctx,
        `videos?${filterCol}=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=${DETAIL_VIDEO_SELECT}&order=created_at.desc&limit=50`
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        if (isMissingRelationOrColumnError(res.status, txt, 'uploader_nickname')) {
          res = await supabaseServiceFetch(
            ctx,
            `videos?${filterCol}=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=${LEGACY_VIDEO_SELECT}&order=created_at.desc&limit=50`
          );
        }
      }
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load your uploads.' }, 502);
      }
      const rows: any = await res.json().catch(() => []);
      const videos = Array.isArray(rows)
        ? await Promise.all(
            rows.map((r) =>
              mapVideoRow(r, { r2Config, includeSignedPlayback: false, includeModerationFields: true })
            )
          )
        : [];
      return videoJson({ success: true, videos });
    } catch {
      return videoJson({ success: false, error: 'Network error fetching your uploads.' }, 502);
    }
  }

  // 6. GET /api/videos (Public Published Listing)
  if (path === '/api/videos' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }

    const category = sanitizeText(url.searchParams.get('category'), 64).toLowerCase();
    const q = sanitizeText(url.searchParams.get('q'), 100);
    const sort = sanitizeText(url.searchParams.get('sort'), 24).toLowerCase() || 'latest';
    const creator = sanitizeText(url.searchParams.get('creator'), 64);
    const rawLimit = Number(url.searchParams.get('limit') || 36);
    const rawOffset = Number(url.searchParams.get('offset') || 0);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(60, Math.round(rawLimit))) : 36;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.round(rawOffset)) : 0;

    const buildQuery = (selectFields: string, includeVisibility: boolean, includeNicknameFilter: boolean): string => {
      const filters: string[] = ['status=eq.published'];
      if (includeVisibility) filters.push('visibility=eq.public');
      if (category && category !== 'all') {
        if (category === 'trending') {
          filters.push('is_trending=eq.true');
        } else {
          filters.push(`category_slug=eq.${encodeURIComponent(category)}`);
        }
      }
      if (creator && includeNicknameFilter) {
        filters.push(`uploader_nickname=ilike.${encodeURIComponent(creator)}`);
      }
      if (q) {
        const cleanPattern = q.replace(/[,()]/g, ' ').trim();
        if (cleanPattern) {
          const orParts = [
            `title.ilike.*${cleanPattern}*`,
            `description.ilike.*${cleanPattern}*`,
          ];
          if (includeNicknameFilter) {
            orParts.push(`uploader_nickname.ilike.*${cleanPattern}*`);
          }
          filters.push(`or=(${orParts.map(encodeURIComponent).join(',')})`);
        }
      }
      let order = 'published_at.desc.nullslast,created_at.desc';
      if (sort === 'trending') {
        order = 'is_trending.desc,view_count.desc,created_at.desc';
      } else if (sort === 'featured') {
        order = 'is_featured.desc,view_count.desc,created_at.desc';
      }
      return `videos?${filters.join('&')}&select=${selectFields}&order=${order}&limit=${limit}&offset=${offset}`;
    };

    const r2Config = resolveVideoR2Config(ctx.env);
    try {
      let res = await supabaseServiceFetch(ctx, buildQuery(PUBLIC_VIDEO_SELECT, true, true));
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (
          isMissingRelationOrColumnError(res.status, errTxt, 'uploader_nickname') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'visibility') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'thumbnail_r2_key')
        ) {
          res = await supabaseServiceFetch(ctx, buildQuery(LEGACY_VIDEO_SELECT, false, false));
        }
      }
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load published videos.' }, 502);
      }
      const rows: any = await res.json().catch(() => []);
      const videos = Array.isArray(rows)
        ? await Promise.all(
            rows.map((r) => mapVideoRow(r, { r2Config, includeSignedPlayback: false }))
          )
        : [];
      return videoJson({
        success: true,
        videos,
        pagination: { limit, offset, count: videos.length },
      });
    } catch {
      return videoJson({ success: false, error: 'Network error fetching videos.' }, 502);
    }
  }

  // 7. POST /api/videos/upload (Real Multipart Upload to Private R2 + pending_review DB record)
  if (path === '/api/videos/upload' && request.method === 'POST') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) {
      return authRes.errorResponse;
    }

    const standingBlock = await ctx.enforceActiveAccountStanding(
      authRes.verifiedUserId,
      authRes.isGuestCaller,
      'all'
    );
    if (standingBlock) return standingBlock;

    if (!ctx.isAuthorizedForAdultRoom(authRes)) {
      return videoJson(
        {
          success: false,
          error: '18+ age verification is required before uploading videos.',
        },
        403
      );
    }

    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }

    const r2Check = resolveVideoR2Config(ctx.env);
    if (!r2Check.configured) {
      return videoJson(
        {
          success: false,
          code: 'VIDEO_R2_UNCONFIGURED',
          missingKeys: r2Check.missingKeys,
          error: r2Check.error,
        },
        503
      );
    }

    // Resolve uploader identity strictly from verified server records
    let uploaderNickname = authRes.guestSession?.nickname || 'Community Creator';
    if (!authRes.isGuestCaller) {
      try {
        const profileRes = await supabaseServiceFetch(
          ctx,
          `profiles?id=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=id,nickname,role,account_status`
        );
        if (!profileRes.ok) {
          return videoJson({ success: false, error: 'Unable to verify uploader account.' }, 502);
        }
        const profiles: any = await profileRes.json().catch(() => []);
        const profile = Array.isArray(profiles) && profiles.length > 0 ? profiles[0] : null;
        if (!profile) {
          return videoJson({ success: false, error: 'Uploader profile not found.' }, 403);
        }
        if (profile.account_status && profile.account_status !== 'active') {
          return videoJson(
            { success: false, error: 'Your account is not active for uploading videos.' },
            403
          );
        }
        const role = String(profile.role || 'user').toLowerCase();
        if (!['user', 'moderator', 'super_user', 'admin'].includes(role)) {
          return videoJson({ success: false, error: 'Uploader role is not eligible.' }, 403);
        }
        uploaderNickname = sanitizeText(profile.nickname || 'Member', 64) || 'Member';
      } catch {
        return videoJson({ success: false, error: 'Failed to verify uploader profile.' }, 502);
      }
    }

    const contentTypeHeader = (request.headers.get('content-type') || '').toLowerCase();
    if (!contentTypeHeader.includes('multipart/form-data')) {
      return videoJson(
        {
          success: false,
          error: 'Video upload requires multipart/form-data containing an MP4 or WebM video file.',
        },
        400
      );
    }

    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return videoJson({ success: false, error: 'Malformed multipart upload form data.' }, 400);
    }

    const adSettingsResult = await fetchAdSettingsRow(ctx);
    const maxUploadBytes = adSettingsResult.ok && adSettingsResult.settings
      ? Math.min(DEFAULT_WORKER_MAX_VIDEO_UPLOAD_BYTES, adSettingsResult.settings.maxUploadSizeMb * 1024 * 1024)
      : DEFAULT_WORKER_MAX_VIDEO_UPLOAD_BYTES;
    const maxDurationSec = adSettingsResult.ok && adSettingsResult.settings
      ? adSettingsResult.settings.maxVideoDurationSeconds
      : 1800;

    const title = sanitizeText(formData.get('title'), 128);
    const description = sanitizeText(formData.get('description'), 2000);
    const categorySlug = sanitizeText(formData.get('categorySlug'), 64).toLowerCase() || 'entertainment';
    const rawVisibility = sanitizeText(formData.get('visibility'), 16).toLowerCase() || 'public';
    const visibility = ALLOWED_VISIBILITIES.has(rawVisibility) ? rawVisibility : 'public';
    const attestationRaw = String(formData.get('uploaderAttestationAccepted') || '').toLowerCase();
    const attestationAccepted = attestationRaw === 'true' || attestationRaw === '1' || attestationRaw === 'on';
    const durationRaw = Number(formData.get('durationSeconds') || 0);
    const durationSeconds = Number.isFinite(durationRaw)
      ? Math.max(0, Math.min(maxDurationSec, Math.round(durationRaw)))
      : 0;

    if (!title || title.length < 3) {
      return videoJson({ success: false, error: 'Video title must be at least 3 characters.' }, 400);
    }
    if (!attestationAccepted) {
      return videoJson(
        { success: false, error: '18+ rights and safety attestation must be accepted.' },
        400
      );
    }

    // Validate category slug against Supabase video_categories (or allowlisted fallback if lookup unavailable)
    let validCategory = ALLOWED_CATEGORY_FALLBACK_SLUGS.has(categorySlug);
    try {
      const catRes = await supabaseServiceFetch(
        ctx,
        `video_categories?slug=eq.${encodeURIComponent(categorySlug)}&select=slug`
      );
      if (catRes.ok) {
        const cats: any = await catRes.json().catch(() => []);
        validCategory = Array.isArray(cats) && cats.length > 0;
      }
    } catch {
      // Keep fallback check
    }
    if (!validCategory) {
      return videoJson({ success: false, error: 'Invalid video category selected.' }, 400);
    }

    const fileField = formData.get('file');
    if (!fileField || typeof fileField === 'string' || typeof (fileField as any).arrayBuffer !== 'function') {
      return videoJson({ success: false, error: 'A valid MP4 or WebM video file is required.' }, 400);
    }

    const uploadedVideoFile = fileField as File;
    if (!uploadedVideoFile.size || uploadedVideoFile.size <= 0) {
      return videoJson({ success: false, error: 'Uploaded video file cannot be empty.' }, 400);
    }
    if (uploadedVideoFile.size > maxUploadBytes) {
      return videoJson(
        {
          success: false,
          error: `Video exceeds maximum upload limit of ${Math.round(maxUploadBytes / (1024 * 1024))} MB.`,
        },
        413
      );
    }

    const videoBytes = new Uint8Array(await uploadedVideoFile.arrayBuffer());
    if (videoBytes.byteLength === 0 || videoBytes.byteLength > maxUploadBytes) {
      return videoJson({ success: false, error: 'Uploaded video file size is invalid.' }, 400);
    }

    const videoValidation = validateMediaBinary({
      fileName: uploadedVideoFile.name || 'upload.mp4',
      mimeType: uploadedVideoFile.type || 'application/octet-stream',
      bytes: videoBytes,
    });
    if (
      !videoValidation.valid ||
      !videoValidation.canonicalMime ||
      !ALLOWED_VIDEO_UPLOAD_MIMES.has(videoValidation.canonicalMime)
    ) {
      return videoJson(
        {
          success: false,
          error:
            videoValidation.error ||
            'Unsupported or disguised video file. Only valid MP4 and WebM files are accepted.',
        },
        400
      );
    }

    // Optional thumbnail image validation
    let thumbBytes: Uint8Array | null = null;
    let thumbValidation: ReturnType<typeof validateMediaBinary> | null = null;
    const thumbField = formData.get('thumbnail');
    if (thumbField && typeof thumbField !== 'string' && typeof (thumbField as any).arrayBuffer === 'function') {
      const thumbFile = thumbField as File;
      if (thumbFile.size > 5 * 1024 * 1024) {
        return videoJson({ success: false, error: 'Thumbnail image cannot exceed 5 MB.' }, 400);
      }
      if (thumbFile.size > 0) {
        thumbBytes = new Uint8Array(await thumbFile.arrayBuffer());
        thumbValidation = validateMediaBinary({
          fileName: thumbFile.name || 'thumb.jpg',
          mimeType: thumbFile.type || 'image/jpeg',
          bytes: thumbBytes,
          imageOnly: true,
        });
        if (
          !thumbValidation.valid ||
          !thumbValidation.canonicalMime ||
          !ALLOWED_THUMBNAIL_MIMES.has(thumbValidation.canonicalMime)
        ) {
          return videoJson(
            {
              success: false,
              error: thumbValidation.error || 'Thumbnail must be a valid JPEG, PNG, or WebP image.',
            },
            400
          );
        }
      }
    }

    const videoId = crypto.randomUUID();
    const datePrefix = new Date().toISOString().slice(0, 7);
    const videoExt = videoValidation.extension === 'webm' ? 'webm' : 'mp4';
    const videoObjectKey = `videos/${datePrefix}/${videoId}.${videoExt}`;
    const thumbObjectKey =
      thumbBytes && thumbValidation?.extension
        ? `videos/thumbs/${datePrefix}/${videoId}.${thumbValidation.extension}`
        : null;

    const r2Binding = (ctx.env?.VIDEO_MEDIA || null) as VideoR2Binding | null;

    const videoPutRes = await putVideoObjectToR2({
      r2Binding,
      config: r2Check.config,
      objectKey: videoObjectKey,
      bytes: videoBytes,
      contentType: videoValidation.canonicalMime,
      customMetadata: {
        videoId,
        uploaderId: authRes.verifiedUserId,
        uploaderType: authRes.isGuestCaller ? 'guest' : 'member',
      },
    });
    if (!videoPutRes.ok) {
      return videoJson(
        {
          success: false,
          error: videoPutRes.error || 'Failed to store uploaded video in private storage.',
        },
        502
      );
    }

    if (thumbObjectKey && thumbBytes && thumbValidation?.canonicalMime) {
      const thumbPutRes = await putVideoObjectToR2({
        r2Binding,
        config: r2Check.config,
        objectKey: thumbObjectKey,
        bytes: thumbBytes,
        contentType: thumbValidation.canonicalMime,
        customMetadata: { videoId },
      });
      if (!thumbPutRes.ok) {
        await deleteVideoObjectFromR2({
          r2Binding,
          config: r2Check.config,
          objectKey: videoObjectKey,
        });
        return videoJson(
          {
            success: false,
            error: thumbPutRes.error || 'Failed to store video thumbnail in private storage.',
          },
          502
        );
      }
    }

    // Force initial pending_review status regardless of any spoofed body parameter
    const insertPayload = {
      id: videoId,
      uploader_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
      uploader_guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
      uploader_nickname: uploaderNickname,
      title,
      description: description || title,
      category_slug: categorySlug,
      video_url: '',
      r2_object_key: videoObjectKey,
      thumbnail_url: '',
      thumbnail_r2_key: thumbObjectKey,
      mime_type: videoValidation.canonicalMime,
      file_size_bytes: videoBytes.byteLength,
      duration_seconds: durationSeconds,
      view_count: 0,
      status: 'pending_review',
      visibility,
      is_featured: false,
      is_trending: false,
      uploader_attestation_accepted: true,
    };

    try {
      const dbRes = await supabaseServiceFetch(ctx, 'videos', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(insertPayload),
      });

      if (!dbRes.ok) {
        const dbErrText = await dbRes.text().catch(() => '');
        // Roll back R2 objects immediately on DB failure
        await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: videoObjectKey });
        if (thumbObjectKey) {
          await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: thumbObjectKey });
        }
        return videoJson(
          {
            success: false,
            error: `Database rejected video metadata persistence: ${dbErrText.slice(0, 140) || `HTTP ${dbRes.status}`}. Uploaded object rolled back.`,
          },
          502
        );
      }

      const insertedRows: any = await dbRes.json().catch(() => []);
      const row = Array.isArray(insertedRows) && insertedRows.length > 0 ? insertedRows[0] : insertPayload;
      const mapped = await mapVideoRow(row, {
        r2Config: r2Check,
        includeSignedPlayback: false,
        includeModerationFields: false,
      });

      return videoJson(
        {
          success: true,
          message: 'Video uploaded securely and queued for Admin moderation review.',
          video: mapped,
        },
        201
      );
    } catch {
      await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: videoObjectKey });
      if (thumbObjectKey) {
        await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: thumbObjectKey });
      }
      return videoJson(
        {
          success: false,
          error: 'Network failure saving uploaded video metadata. Storage object rolled back.',
        },
        502
      );
    }
  }

  // 8. POST /api/videos/:id/view (Controlled View Counter)
  const viewMatch = path.match(/^\/api\/videos\/([^/]+)\/view$/);
  if (viewMatch && request.method === 'POST') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    const videoId = decodeURIComponent(viewMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Video not found.' }, 404);
    }

    const dedupKey = `${getClientIp(request)}:${videoId}`;
    const lastView = viewDedupCache.get(dedupKey) || 0;
    if (Date.now() - lastView < VIEW_COOLDOWN_MS) {
      return videoJson({ success: true, counted: false });
    }
    viewDedupCache.set(dedupKey, Date.now());

    try {
      const checkRes = await supabaseServiceFetch(
        ctx,
        `videos?id=eq.${encodeURIComponent(videoId)}&status=eq.published&select=id,view_count`
      );
      if (!checkRes.ok) {
        return videoJson({ success: false, error: 'Failed to verify video.' }, 502);
      }
      const rows: any = await checkRes.json().catch(() => []);
      if (!Array.isArray(rows) || rows.length === 0) {
        return videoJson({ success: false, error: 'Published video not found.' }, 404);
      }
      const nextViews = Number(rows[0]?.view_count || 0) + 1;
      await supabaseServiceFetch(ctx, `videos?id=eq.${encodeURIComponent(videoId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ view_count: nextViews }),
      });
      return videoJson({ success: true, counted: true, viewCount: nextViews });
    } catch {
      return videoJson({ success: false, error: 'Failed to update view count.' }, 502);
    }
  }

  // 9. POST /api/videos/:id/report (Verified Auth + Video Existence Check + DB Persistence)
  const reportMatch = path.match(/^\/api\/videos\/([^/]+)\/report$/);
  if (reportMatch && request.method === 'POST') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) {
      return authRes.errorResponse;
    }

    const standingBlock = await ctx.enforceActiveAccountStanding(
      authRes.verifiedUserId,
      authRes.isGuestCaller,
      'all'
    );
    if (standingBlock) return standingBlock;

    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }

    const videoId = decodeURIComponent(reportMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Target video not found.' }, 404);
    }

    const body: any = await request.json().catch(() => null);
    const reason = sanitizeText(body?.reason, 64).toLowerCase();
    const details = sanitizeText(body?.details, 1000);
    if (!ALLOWED_REPORT_REASONS.has(reason)) {
      return videoJson(
        {
          success: false,
          error: 'Invalid report reason. Please choose one of the supported report categories.',
        },
        400
      );
    }

    const reportKey = `${authRes.verifiedUserId}:${videoId}`;
    const lastReportAt = reportRateCache.get(reportKey) || 0;
    if (Date.now() - lastReportAt < REPORT_COOLDOWN_MS) {
      return videoJson(
        { success: false, error: 'You have already submitted a report for this video recently.' },
        429,
        { 'Retry-After': '30' }
      );
    }

    try {
      const videoCheck = await supabaseServiceFetch(
        ctx,
        `videos?id=eq.${encodeURIComponent(videoId)}&select=id,status`
      );
      if (!videoCheck.ok) {
        return videoJson({ success: false, error: 'Failed to verify target video.' }, 502);
      }
      const rows: any = await videoCheck.json().catch(() => []);
      if (!Array.isArray(rows) || rows.length === 0) {
        return videoJson({ success: false, error: 'Target video not found.' }, 404);
      }

      // Check existing open report by same verified user/guest
      const reporterCol = authRes.isGuestCaller ? 'reporter_guest_id' : 'reporter_user_id';
      const dupCheck = await supabaseServiceFetch(
        ctx,
        `video_reports?video_id=eq.${encodeURIComponent(videoId)}&${reporterCol}=eq.${encodeURIComponent(authRes.verifiedUserId)}&status=eq.received&select=id`
      );
      if (dupCheck.ok) {
        const dups: any = await dupCheck.json().catch(() => []);
        if (Array.isArray(dups) && dups.length > 0) {
          return videoJson(
            { success: false, error: 'You have already reported this video for moderation review.' },
            409
          );
        }
      }

      const insertRes = await supabaseServiceFetch(ctx, 'video_reports', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          video_id: videoId,
          reporter_user_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
          reporter_guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
          reason,
          details: details || null,
          status: 'received',
        }),
      });

      if (!insertRes.ok) {
        return videoJson({ success: false, error: 'Failed to submit video report.' }, 502);
      }
      reportRateCache.set(reportKey, Date.now());
      const createdRows: any = await insertRes.json().catch(() => []);
      const reportId = Array.isArray(createdRows) && createdRows[0]?.id ? createdRows[0].id : undefined;

      return videoJson(
        {
          success: true,
          message: 'Report submitted for Admin moderation review.',
          reportId,
        },
        201
      );
    } catch {
      return videoJson({ success: false, error: 'Network error submitting report.' }, 502);
    }
  }

  // 10. GET /api/videos/:id (Public Published Detail + Short-Lived Signed Playback URL)
  const detailMatch = path.match(/^\/api\/videos\/([^/]+)$/);
  if (detailMatch && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    const videoId = decodeURIComponent(detailMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Video not found.' }, 404);
    }

    try {
      let res = await supabaseServiceFetch(
        ctx,
        `videos?id=eq.${encodeURIComponent(videoId)}&select=${DETAIL_VIDEO_SELECT}`
      );
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (
          isMissingRelationOrColumnError(res.status, errTxt, 'r2_object_key') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'uploader_nickname')
        ) {
          res = await supabaseServiceFetch(
            ctx,
            `videos?id=eq.${encodeURIComponent(videoId)}&select=${LEGACY_VIDEO_SELECT}`
          );
        }
      }
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load video.' }, 502);
      }
      const rows: any = await res.json().catch(() => []);
      if (!Array.isArray(rows) || rows.length === 0) {
        return videoJson({ success: false, error: 'Video not found.' }, 404);
      }

      const row = rows[0];
      const isPubliclyPlayable =
        row?.status === 'published' && (!row?.visibility || row.visibility === 'public' || row.visibility === 'unlisted');

      if (!isPubliclyPlayable) {
        // Only Admin or verified owner can inspect pending/rejected/private metadata (still blocked publicly)
        let allowedPreview = false;
        if (ctx.checkAdminCookieOrHeader) {
          const adminUser = await ctx.checkAdminCookieOrHeader(request);
          if (adminUser) allowedPreview = true;
        }
        if (!allowedPreview) {
          return videoJson({ success: false, error: 'Video not found.' }, 404);
        }
      }

      // Fail closed if private R2 config is missing when issuing playback URL
      const r2Check = resolveVideoR2Config(ctx.env);
      if (!r2Check.configured) {
        return videoJson(
          {
            success: false,
            code: 'VIDEO_R2_UNCONFIGURED',
            missingKeys: r2Check.missingKeys,
            error: r2Check.error,
          },
          503
        );
      }

      const video = await mapVideoRow(row, {
        r2Config: r2Check,
        includeSignedPlayback: true,
        includeModerationFields: false,
      });

      if (!video.videoUrl) {
        return videoJson(
          {
            success: false,
            code: 'VIDEO_SOURCE_UNAVAILABLE',
            error: 'Video playback source is unavailable.',
          },
          503
        );
      }

      return videoJson({ success: true, video });
    } catch {
      return videoJson({ success: false, error: 'Network error retrieving video.' }, 502);
    }
  }

  return videoJson({ success: false, error: 'Video endpoint not found.' }, 404);
}

/**
 * ADMIN-ONLY VIDEO MODERATION & VAST AD CONFIGURATION
 * Must be invoked strictly AFTER /api/admin/* fail-closed JWT + CSRF validation in worker.ts!
 */
export async function handleAdminVideoPlatformRoute(
  request: Request,
  url: URL,
  normalizedAdminPath: string,
  adminCtx: {
    baseSupabaseUrl: string;
    supabaseServiceKey: string;
    verifiedAdminUsername: string;
    isDevMode: boolean;
    env: Record<string, any>;
    noStoreHeaders: Record<string, string>;
  }
): Promise<Response | null> {
  if (
    normalizedAdminPath !== '/api/admin/videos' &&
    !normalizedAdminPath.startsWith('/api/admin/videos/')
  ) {
    return null;
  }

  if (!adminCtx.baseSupabaseUrl || !adminCtx.supabaseServiceKey) {
    return videoJson(
      { success: false, error: 'Database bindings not configured for Admin video governance.' },
      503,
      adminCtx.noStoreHeaders
    );
  }

  const recordAudit = (
    action: string,
    targetType: string,
    targetId: string,
    details: Record<string, any>
  ): Promise<AdminAuditWriteResult> =>
    recordAdminAuditLog(
      adminCtx.baseSupabaseUrl,
      adminCtx.supabaseServiceKey,
      adminCtx.verifiedAdminUsername,
      action,
      targetType,
      targetId,
      details
    );

  // 1. GET /api/admin/videos/ad-settings & POST /api/admin/videos/ad-settings
  if (normalizedAdminPath === '/api/admin/videos/ad-settings') {
    if (request.method === 'GET') {
      const result = await fetchAdSettingsRow({
        baseSupabaseUrl: adminCtx.baseSupabaseUrl,
        supabaseServiceKey: adminCtx.supabaseServiceKey,
        isDevMode: adminCtx.isDevMode,
        env: adminCtx.env,
        authenticateRequest: async () => ({ errorResponse: new Response(null, { status: 401 }) }),
        enforceActiveAccountStanding: async () => null,
        isAuthorizedForAdultRoom: () => false,
      });
      if (!result.ok || !result.settings) {
        return videoJson(
          { success: false, error: result.error || 'Failed to load VAST settings.' },
          502,
          adminCtx.noStoreHeaders
        );
      }
      return videoJson({ success: true, settings: result.settings }, 200, adminCtx.noStoreHeaders);
    }

    if (request.method === 'POST' || request.method === 'PATCH') {
      const body: any = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') {
        return videoJson({ success: false, error: 'Invalid settings payload.' }, 400, adminCtx.noStoreHeaders);
      }

      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
      const vastUrl = typeof body.vastUrl === 'string' ? body.vastUrl.trim() : EXOCLICK_CONFIG.inStreamVastUrl;
      if (enabled && (!isValidVastUrl(vastUrl, adminCtx.isDevMode) || isLegacyPlaceholderVastUrl(vastUrl))) {
        return videoJson(
          {
            success: false,
            error: 'VAST URL must be a valid non-placeholder HTTPS endpoint (or localhost HTTP in dev).',
          },
          400,
          adminCtx.noStoreHeaders
        );
      }

      const preRollEnabled = body.preRollEnabled !== undefined ? Boolean(body.preRollEnabled) : true;
      const midRollEnabled = Boolean(body.midRollEnabled);
      const postRollEnabled = Boolean(body.postRollEnabled);
      const midRollDelaySeconds = Math.max(
        15,
        Math.min(3600, Math.round(Number(body.midRollDelaySeconds ?? 120) || 120))
      );
      const skipSeconds = Math.max(0, Math.min(30, Math.round(Number(body.skipSeconds ?? 5) || 5)));
      const frequency = ALLOWED_AD_FREQUENCIES.has(body.frequency) ? body.frequency : 'every_video';
      const maxUploadSizeMb = Math.max(5, Math.min(100, Math.round(Number(body.maxUploadSizeMb ?? 100) || 100)));
      const maxVideoDurationSeconds = Math.max(
        30,
        Math.min(3600, Math.round(Number(body.maxVideoDurationSeconds ?? 1800) || 1800))
      );

      const updatePayload: Record<string, any> = {
        id: 1,
        enabled,
        vast_url: vastUrl,
        pre_roll_enabled: preRollEnabled,
        mid_roll_enabled: midRollEnabled,
        mid_roll_delay_seconds: midRollDelaySeconds,
        post_roll_enabled: postRollEnabled,
        skip_seconds: skipSeconds,
        frequency,
        max_upload_size_mb: maxUploadSizeMb,
        max_video_duration_seconds: maxVideoDurationSeconds,
        updated_by: adminCtx.verifiedAdminUsername,
        updated_at: new Date().toISOString(),
      };

      const upsertHeaders = { Prefer: 'resolution=merge-duplicates,return=representation' };
      let saveRes = await supabaseServiceFetch(adminCtx, 'video_ad_settings', {
        method: 'POST',
        headers: upsertHeaders,
        body: JSON.stringify(updatePayload),
      });

      if (!saveRes.ok) {
        const errTxt = await saveRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(saveRes.status, errTxt, 'max_upload_size_mb')) {
          delete updatePayload.max_upload_size_mb;
          delete updatePayload.max_video_duration_seconds;
          delete updatePayload.updated_by;
          saveRes = await supabaseServiceFetch(adminCtx, 'video_ad_settings', {
            method: 'POST',
            headers: upsertHeaders,
            body: JSON.stringify(updatePayload),
          });
        }
      }

      if (!saveRes.ok) {
        return videoJson(
          { success: false, error: `Failed to save VAST settings (HTTP ${saveRes.status}).` },
          502,
          adminCtx.noStoreHeaders
        );
      }

      const auditRes = await recordAudit('update_video_ad_settings', 'video_ad_settings', '1', {
        enabled,
        vastUrl,
        preRollEnabled,
        midRollEnabled,
        midRollDelaySeconds,
        postRollEnabled,
        skipSeconds,
        frequency,
        maxUploadSizeMb,
      });

      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'VAST settings saved but Admin audit log write failed.',
        });
      }

      const rows: any = await saveRes.json().catch(() => []);
      const saved = normalizeAdSettingsRow(
        Array.isArray(rows) && rows[0] ? rows[0] : updatePayload,
        adminCtx.isDevMode
      );
      return videoJson(
        { success: true, auditRecorded: true, settings: saved },
        200,
        adminCtx.noStoreHeaders
      );
    }
  }

  // 2. GET /api/admin/videos/reports
  if (normalizedAdminPath === '/api/admin/videos/reports' && request.method === 'GET') {
    const res = await supabaseServiceFetch(
      adminCtx,
      'video_reports?select=id,video_id,reporter_user_id,reporter_guest_id,reason,details,status,resolved_by,resolved_at,resolution_notes,created_at,videos(title,status)&order=created_at.desc&limit=100'
    );
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      if (isMissingRelationOrColumnError(res.status, errTxt, 'resolved_by')) {
        const legacyRes = await supabaseServiceFetch(
          adminCtx,
          'video_reports?select=id,video_id,reporter_user_id,reporter_guest_id,reason,details,status,created_at&order=created_at.desc&limit=100'
        );
        if (legacyRes.ok) {
          const rows: any = await legacyRes.json().catch(() => []);
          return videoJson({ success: true, reports: rows || [] }, 200, adminCtx.noStoreHeaders);
        }
      }
      return videoJson(
        { success: false, error: 'Failed to load video reports.' },
        502,
        adminCtx.noStoreHeaders
      );
    }
    const reports: any = await res.json().catch(() => []);
    return videoJson({ success: true, reports: reports || [] }, 200, adminCtx.noStoreHeaders);
  }

  // 3. POST /api/admin/videos/reports/:reportId/resolve
  const reportResolveMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/reports\/([^/]+)\/resolve$/);
  if (reportResolveMatch && request.method === 'POST') {
    const reportId = decodeURIComponent(reportResolveMatch[1]).trim();
    if (!UUID_REGEX.test(reportId)) {
      return videoJson({ success: false, error: 'Invalid report ID.' }, 400, adminCtx.noStoreHeaders);
    }
    const body: any = await request.json().catch(() => ({}));
    const nextStatus = body?.status === 'dismissed' ? 'dismissed' : 'resolved';
    const notes = sanitizeText(body?.notes, 500);

    const patchRes = await supabaseServiceFetch(
      adminCtx,
      `video_reports?id=eq.${encodeURIComponent(reportId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          status: nextStatus,
          resolved_by: adminCtx.verifiedAdminUsername,
          resolved_at: new Date().toISOString(),
          resolution_notes: notes || null,
        }),
      }
    );
    if (!patchRes.ok) {
      return videoJson(
        { success: false, error: 'Failed to update video report status.' },
        502,
        adminCtx.noStoreHeaders
      );
    }
    const rows: any = await patchRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return videoJson({ success: false, error: 'Report not found.' }, 404, adminCtx.noStoreHeaders);
    }

    const auditRes = await recordAudit('resolve_video_report', 'video_report', reportId, {
      status: nextStatus,
      notes,
    });
    if (!auditRes.ok) {
      return buildAuditFailureResponse(auditRes, {
        rolledBack: false,
        mutationApplied: true,
        partialAction: 'Video report resolved but audit log write failed.',
      });
    }
    return videoJson({ success: true, auditRecorded: true, report: rows[0] }, 200, adminCtx.noStoreHeaders);
  }

  // 4. GET /api/admin/videos (List all statuses for Admin moderation)
  if (normalizedAdminPath === '/api/admin/videos' && request.method === 'GET') {
    const statusFilter = sanitizeText(url.searchParams.get('status'), 24).toLowerCase();
    const filterPart =
      statusFilter && statusFilter !== 'all'
        ? `&status=eq.${encodeURIComponent(statusFilter)}`
        : '';

    let res = await supabaseServiceFetch(
      adminCtx,
      `videos?select=${DETAIL_VIDEO_SELECT}${filterPart}&order=created_at.desc&limit=100`
    );
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      if (isMissingRelationOrColumnError(res.status, errTxt, 'r2_object_key')) {
        res = await supabaseServiceFetch(
          adminCtx,
          `videos?select=${LEGACY_VIDEO_SELECT}${filterPart}&order=created_at.desc&limit=100`
        );
      }
    }
    if (!res.ok) {
      return videoJson({ success: false, error: 'Failed to list videos.' }, 502, adminCtx.noStoreHeaders);
    }
    const rows: any = await res.json().catch(() => []);
    const r2Check = resolveVideoR2Config(adminCtx.env);
    const videos = Array.isArray(rows)
      ? await Promise.all(
          rows.map((r) =>
            mapVideoRow(r, {
              r2Config: r2Check,
              includeSignedPlayback: r2Check.configured,
              includeModerationFields: true,
            })
          )
        )
      : [];

    return videoJson(
      {
        success: true,
        r2Configured: r2Check.configured,
        videos,
      },
      200,
      adminCtx.noStoreHeaders
    );
  }

  // 5. POST /api/admin/videos/:id/approve
  const approveMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/([^/]+)\/approve$/);
  if (approveMatch && request.method === 'POST') {
    const videoId = decodeURIComponent(approveMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Invalid video ID.' }, 400, adminCtx.noStoreHeaders);
    }
    const body: any = await request.json().catch(() => ({}));
    const existingRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}&select=id,status,published_at,moderated_by,moderated_at,moderation_reason`
    );
    if (!existingRes.ok) {
      return videoJson({ success: false, error: 'Failed to query video record.' }, 502, adminCtx.noStoreHeaders);
    }
    const existingRows: any = await existingRes.json().catch(() => []);
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      return videoJson({ success: false, error: 'Video not found.' }, 404, adminCtx.noStoreHeaders);
    }
    const prev = existingRows[0];
    const nowIso = new Date().toISOString();
    const patchPayload: Record<string, any> = {
      status: 'published',
      published_at: prev.published_at || nowIso,
      moderated_by: adminCtx.verifiedAdminUsername,
      moderated_at: nowIso,
      moderation_reason: sanitizeText(body?.reason, 500) || null,
      updated_at: nowIso,
    };
    if (body?.isFeatured !== undefined) patchPayload.is_featured = Boolean(body.isFeatured);
    if (body?.isTrending !== undefined) patchPayload.is_trending = Boolean(body.isTrending);

    const patchRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(patchPayload),
      }
    );
    if (!patchRes.ok) {
      return videoJson({ success: false, error: 'Failed to publish video.' }, 502, adminCtx.noStoreHeaders);
    }

    const auditRes = await recordAudit('approve_video', 'video', videoId, {
      previousStatus: prev.status,
      nextStatus: 'published',
    });
    if (!auditRes.ok) {
      const rollbackRes = await supabaseServiceFetch(
        adminCtx,
        `videos?id=eq.${encodeURIComponent(videoId)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            status: prev.status,
            published_at: prev.published_at,
            moderated_by: prev.moderated_by,
            moderated_at: prev.moderated_at,
            moderation_reason: prev.moderation_reason,
          }),
        }
      ).catch(() => null);
      const rolledBack = Boolean(rollbackRes && rollbackRes.ok);
      return buildAuditFailureResponse(auditRes, {
        rolledBack,
        mutationApplied: !rolledBack,
        partialAction: rolledBack
          ? 'Video publish rolled back because Admin audit logging failed.'
          : 'Video published but Admin audit logging failed.',
      });
    }

    const updatedRows: any = await patchRes.json().catch(() => []);
    const r2Check = resolveVideoR2Config(adminCtx.env);
    const mapped = await mapVideoRow(updatedRows[0] || { ...prev, ...patchPayload }, {
      r2Config: r2Check,
      includeSignedPlayback: false,
      includeModerationFields: true,
    });
    return videoJson(
      { success: true, auditRecorded: true, video: mapped },
      200,
      adminCtx.noStoreHeaders
    );
  }

  // 6. POST /api/admin/videos/:id/reject
  const rejectMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/([^/]+)\/reject$/);
  if (rejectMatch && request.method === 'POST') {
    const videoId = decodeURIComponent(rejectMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Invalid video ID.' }, 400, adminCtx.noStoreHeaders);
    }
    const body: any = await request.json().catch(() => ({}));
    const reason = sanitizeText(body?.reason, 500);
    if (!reason || reason.length < 3) {
      return videoJson(
        { success: false, error: 'Rejection reason is required (at least 3 characters).' },
        400,
        adminCtx.noStoreHeaders
      );
    }

    const existingRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}&select=id,status,moderated_by,moderated_at,moderation_reason`
    );
    if (!existingRes.ok) {
      return videoJson({ success: false, error: 'Failed to load video record.' }, 502, adminCtx.noStoreHeaders);
    }
    const existingRows: any = await existingRes.json().catch(() => []);
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      return videoJson({ success: false, error: 'Video not found.' }, 404, adminCtx.noStoreHeaders);
    }
    const prev = existingRows[0];
    const nowIso = new Date().toISOString();

    const patchRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          status: 'rejected',
          moderation_reason: reason,
          moderated_by: adminCtx.verifiedAdminUsername,
          moderated_at: nowIso,
          updated_at: nowIso,
        }),
      }
    );
    if (!patchRes.ok) {
      return videoJson({ success: false, error: 'Failed to reject video.' }, 502, adminCtx.noStoreHeaders);
    }

    const auditRes = await recordAudit('reject_video', 'video', videoId, {
      previousStatus: prev.status,
      reason,
    });
    if (!auditRes.ok) {
      const rollbackRes = await supabaseServiceFetch(
        adminCtx,
        `videos?id=eq.${encodeURIComponent(videoId)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            status: prev.status,
            moderation_reason: prev.moderation_reason,
            moderated_by: prev.moderated_by,
            moderated_at: prev.moderated_at,
          }),
        }
      ).catch(() => null);
      const rolledBack = Boolean(rollbackRes && rollbackRes.ok);
      return buildAuditFailureResponse(auditRes, {
        rolledBack,
        mutationApplied: !rolledBack,
        partialAction: rolledBack
          ? 'Video rejection rolled back because Admin audit logging failed.'
          : 'Video rejected but Admin audit logging failed.',
      });
    }

    const rows: any = await patchRes.json().catch(() => []);
    const mapped = await mapVideoRow(rows[0] || { ...prev, status: 'rejected' }, {
      includeModerationFields: true,
    });
    return videoJson(
      { success: true, auditRecorded: true, video: mapped },
      200,
      adminCtx.noStoreHeaders
    );
  }

  // 7. POST /api/admin/videos/:id/takedown
  const takedownMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/([^/]+)\/takedown$/);
  if (takedownMatch && request.method === 'POST') {
    const videoId = decodeURIComponent(takedownMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Invalid video ID.' }, 400, adminCtx.noStoreHeaders);
    }
    const body: any = await request.json().catch(() => ({}));
    const reason = sanitizeText(body?.reason, 500);
    const deleteObject = Boolean(body?.deleteObject);
    if (!reason || reason.length < 3) {
      return videoJson(
        { success: false, error: 'Takedown reason is required (at least 3 characters).' },
        400,
        adminCtx.noStoreHeaders
      );
    }

    const existingRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}&select=id,status,r2_object_key,thumbnail_r2_key`
    );
    if (!existingRes.ok) {
      return videoJson({ success: false, error: 'Failed to load video record.' }, 502, adminCtx.noStoreHeaders);
    }
    const existingRows: any = await existingRes.json().catch(() => []);
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      return videoJson({ success: false, error: 'Video not found.' }, 404, adminCtx.noStoreHeaders);
    }
    const prev = existingRows[0];
    const nowIso = new Date().toISOString();

    const patchRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          status: 'takedown',
          is_featured: false,
          is_trending: false,
          moderation_reason: reason,
          moderated_by: adminCtx.verifiedAdminUsername,
          moderated_at: nowIso,
          updated_at: nowIso,
        }),
      }
    );
    if (!patchRes.ok) {
      return videoJson({ success: false, error: 'Failed to take down video.' }, 502, adminCtx.noStoreHeaders);
    }

    let r2Deleted = false;
    if (deleteObject && isValidVideoObjectKey(prev.r2_object_key)) {
      const r2Check = resolveVideoR2Config(adminCtx.env);
      const r2Binding = (adminCtx.env?.VIDEO_MEDIA || null) as VideoR2Binding | null;
      r2Deleted = await deleteVideoObjectFromR2({
        r2Binding,
        config: r2Check.configured ? r2Check.config : null,
        objectKey: prev.r2_object_key,
      });
      if (isValidVideoObjectKey(prev.thumbnail_r2_key)) {
        await deleteVideoObjectFromR2({
          r2Binding,
          config: r2Check.configured ? r2Check.config : null,
          objectKey: prev.thumbnail_r2_key,
        });
      }
    }

    const auditRes = await recordAudit('takedown_video', 'video', videoId, {
      previousStatus: prev.status,
      reason,
      deleteObject,
      r2Deleted,
    });
    if (!auditRes.ok) {
      return buildAuditFailureResponse(auditRes, {
        rolledBack: false,
        mutationApplied: true,
        partialAction: 'Video taken down but Admin audit log write failed.',
      });
    }

    const rows: any = await patchRes.json().catch(() => []);
    return videoJson(
      { success: true, auditRecorded: true, r2Deleted, video: rows[0] || { id: videoId, status: 'takedown' } },
      200,
      adminCtx.noStoreHeaders
    );
  }

  // 8. PATCH /api/admin/videos/:id
  const patchMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/([^/]+)$/);
  if (patchMatch && request.method === 'PATCH') {
    const videoId = decodeURIComponent(patchMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Invalid video ID.' }, 400, adminCtx.noStoreHeaders);
    }
    const body: any = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return videoJson({ success: false, error: 'Invalid update payload.' }, 400, adminCtx.noStoreHeaders);
    }

    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    if (body.isFeatured !== undefined) updates.is_featured = Boolean(body.isFeatured);
    if (body.isTrending !== undefined) updates.is_trending = Boolean(body.isTrending);
    if (typeof body.visibility === 'string' && ALLOWED_VISIBILITIES.has(body.visibility)) {
      updates.visibility = body.visibility;
    }
    if (typeof body.title === 'string' && body.title.trim().length >= 3) {
      updates.title = sanitizeText(body.title, 128);
    }
    if (typeof body.description === 'string') {
      updates.description = sanitizeText(body.description, 2000);
    }
    if (typeof body.categorySlug === 'string' && body.categorySlug.trim().length > 0) {
      updates.category_slug = sanitizeText(body.categorySlug, 64).toLowerCase();
    }

    const patchRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(updates),
      }
    );
    if (!patchRes.ok) {
      return videoJson({ success: false, error: 'Failed to update video metadata.' }, 502, adminCtx.noStoreHeaders);
    }
    const rows: any = await patchRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return videoJson({ success: false, error: 'Video not found.' }, 404, adminCtx.noStoreHeaders);
    }

    const auditRes = await recordAudit('update_video', 'video', videoId, updates);
    if (!auditRes.ok) {
      return buildAuditFailureResponse(auditRes, {
        rolledBack: false,
        mutationApplied: true,
        partialAction: 'Video metadata updated but Admin audit log write failed.',
      });
    }

    const mapped = await mapVideoRow(rows[0], { includeModerationFields: true });
    return videoJson(
      { success: true, auditRecorded: true, video: mapped },
      200,
      adminCtx.noStoreHeaders
    );
  }

  return null;
}
