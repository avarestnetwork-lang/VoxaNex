import { EXOCLICK_CONFIG } from '../config/adsConfig';
import type {
  VideoAdSettings,
  VideoCategory,
  VideoComment,
  VideoEngagementSummary,
  VideoItem,
  VideoPlatformSettings,
  VideoTag,
} from '../types';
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
  execCtx?: { waitUntil?: (promise: Promise<any>) => void };
  onPublicCacheHit?: (bucket: 'sitemaps' | 'videosPublic') => void;
  authenticateRequest: (request: Request, url: URL) => Promise<VideoAuthIdentity | { errorResponse: Response }>;
  enforceActiveAccountStanding: (userId: string, isGuest: boolean, scope: VideoStandingScope) => Promise<Response | null>;
  isAuthorizedForAdultRoom: (authResult: VideoAuthIdentity) => boolean;
  checkAdminCookieOrHeader?: (request: Request) => Promise<string | null>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_VIDEO_UPLOAD_MIMES = new Set(['video/mp4', 'video/webm']);
const ALLOWED_THUMBNAIL_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VISIBILITIES = new Set(['public', 'unlisted', 'private']);
const ALLOWED_VIDEO_STATUSES = new Set(['pending_review', 'published', 'rejected', 'takedown']);
const VIDEO_PLATFORM_MIGRATION_FILE = 'supabase/migrations/20261205000001_video_platform_redesign_player_seo_tags.sql';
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

export const DEFAULT_VIDEO_PLATFORM_SETTINGS: VideoPlatformSettings = {
  playbackSpeedEnabled: true,
  pipEnabled: true,
  keyboardShortcutsEnabled: true,
  doubleTapSeekEnabled: true,
  autoPlayNext: false,
  heroH1: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
  heroDescription:
    'Explore curated 18+ community uploads, trending HD clips, Shorts, and creator channels on ChatLustora Video Hub.',
  heroCtaLabel: 'Watch Now',
  seoTitle: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
  seoMetaDescription:
    'Watch Free Porn Videos & XXX Movies - Sex Videos Tube on ChatLustora Video Hub. Stream trending 18+ community clips, categories, shorts, and verified creator channels.',
};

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

function getDefaultEdgeCache(): Cache | null {
  try {
    if (typeof caches !== 'undefined' && (caches as any).default) {
      return (caches as any).default as Cache;
    }
  } catch {
    // Ignore in environments without Cloudflare Cache API
  }
  return null;
}

function isAnonymousCacheablePublicGet(request: Request): boolean {
  if (request.method !== 'GET') return false;
  if (request.headers.get('Authorization')) return false;
  if (request.headers.get('Cookie')) return false;
  return true;
}

async function runPublicAnonCache(
  request: Request,
  ctx: Pick<VideoWorkerContext, 'execCtx' | 'onPublicCacheHit'>,
  cacheControlValue: string,
  bucket: 'sitemaps' | 'videosPublic',
  producer: () => Promise<Response>
): Promise<Response> {
  if (!isAnonymousCacheablePublicGet(request)) {
    return producer();
  }

  const edgeCache = getDefaultEdgeCache();
  const cacheKeyReq = new Request(request.url, { method: 'GET' });

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKeyReq);
      if (cached) {
        ctx.onPublicCacheHit?.(bucket);
        return new Response(cached.body, cached);
      }
    } catch {
      // Cache lookup non-fatal; proceed to origin fetch
    }
  }

  const response = await producer();
  if (response.status !== 200) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set('Cache-Control', cacheControlValue);
  const cacheableResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  if (edgeCache) {
    try {
      const putPromise = edgeCache.put(cacheKeyReq, cacheableResponse.clone());
      if (ctx.execCtx?.waitUntil) {
        ctx.execCtx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    } catch {
      // Non-fatal if cache write fails
    }
  }

  return cacheableResponse;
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

export function normalizeTaxonomySlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function normalizeTagList(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v === 'string') items.push(v);
    }
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const v of parsed) {
            if (typeof v === 'string') items.push(v);
          }
        }
      } catch {
        trimmed.split(',').forEach((part) => items.push(part));
      }
    } else if (trimmed) {
      trimmed.split(',').forEach((part) => items.push(part));
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const slug = normalizeTaxonomySlug(item);
    if (slug && slug.length >= 2 && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
      if (out.length >= 12) break;
    }
  }
  return out;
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

function normalizePlatformSettingsRow(row: any): VideoPlatformSettings {
  return {
    playbackSpeedEnabled:
      typeof row?.playback_speed_enabled === 'boolean'
        ? row.playback_speed_enabled
        : DEFAULT_VIDEO_PLATFORM_SETTINGS.playbackSpeedEnabled,
    pipEnabled:
      typeof row?.pip_enabled === 'boolean' ? row.pip_enabled : DEFAULT_VIDEO_PLATFORM_SETTINGS.pipEnabled,
    keyboardShortcutsEnabled:
      typeof row?.keyboard_shortcuts_enabled === 'boolean'
        ? row.keyboard_shortcuts_enabled
        : DEFAULT_VIDEO_PLATFORM_SETTINGS.keyboardShortcutsEnabled,
    doubleTapSeekEnabled:
      typeof row?.double_tap_seek_enabled === 'boolean'
        ? row.double_tap_seek_enabled
        : DEFAULT_VIDEO_PLATFORM_SETTINGS.doubleTapSeekEnabled,
    autoPlayNext:
      typeof row?.auto_play_next === 'boolean'
        ? row.auto_play_next
        : DEFAULT_VIDEO_PLATFORM_SETTINGS.autoPlayNext,
    heroH1: sanitizeText(row?.hero_h1, 160) || DEFAULT_VIDEO_PLATFORM_SETTINGS.heroH1,
    heroDescription: sanitizeText(row?.hero_description, 500) || DEFAULT_VIDEO_PLATFORM_SETTINGS.heroDescription,
    heroCtaLabel: sanitizeText(row?.hero_cta_label, 48) || DEFAULT_VIDEO_PLATFORM_SETTINGS.heroCtaLabel,
    seoTitle: sanitizeText(row?.seo_title, 160) || DEFAULT_VIDEO_PLATFORM_SETTINGS.seoTitle,
    seoMetaDescription:
      sanitizeText(row?.seo_meta_description, 320) || DEFAULT_VIDEO_PLATFORM_SETTINGS.seoMetaDescription,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : undefined,
    updatedBy: typeof row?.updated_by === 'string' ? row.updated_by : undefined,
  };
}

async function fetchPlatformSettingsRow(
  ctx: Pick<VideoWorkerContext, 'baseSupabaseUrl' | 'supabaseServiceKey'>
): Promise<{ ok: boolean; settings: VideoPlatformSettings; tableMissing?: boolean }> {
  if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
    return { ok: true, settings: { ...DEFAULT_VIDEO_PLATFORM_SETTINGS }, tableMissing: true };
  }
  try {
    const res = await supabaseServiceFetch(
      ctx,
      'video_platform_settings?id=eq.1&select=id,playback_speed_enabled,pip_enabled,keyboard_shortcuts_enabled,double_tap_seek_enabled,auto_play_next,hero_h1,hero_description,hero_cta_label,seo_title,seo_meta_description,updated_by,updated_at'
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (isMissingRelationOrColumnError(res.status, txt, 'video_platform_settings')) {
        return { ok: true, settings: { ...DEFAULT_VIDEO_PLATFORM_SETTINGS }, tableMissing: true };
      }
      return { ok: true, settings: { ...DEFAULT_VIDEO_PLATFORM_SETTINGS }, tableMissing: true };
    }
    const rows: any = await res.json().catch(() => []);
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : {};
    return { ok: true, settings: normalizePlatformSettingsRow(row) };
  } catch {
    return { ok: true, settings: { ...DEFAULT_VIDEO_PLATFORM_SETTINGS }, tableMissing: true };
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
    tags: Array.isArray(row?.tags) ? normalizeTagList(row.tags) : [],
    seoTitle: row?.seo_title ? String(row.seo_title) : undefined,
    seoMetaDescription: row?.seo_meta_description ? String(row.seo_meta_description) : undefined,
    isShort: Boolean(row?.is_short),
    likesCount: Number(row?.likes_count || 0),
    dislikesCount: Number(row?.dislikes_count || 0),
    commentsCount: Number(row?.comments_count || 0),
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
    visibility: (row?.visibility ? String(row.visibility) : 'public') as VideoItem['visibility'],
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

const PUBLIC_VIDEO_SELECT_EXT =
  'id,uploader_id,uploader_guest_id,uploader_nickname,title,description,category_slug,tags,seo_title,seo_meta_description,is_short,likes_count,dislikes_count,comments_count,thumbnail_url,thumbnail_r2_key,duration_seconds,view_count,status,visibility,is_featured,is_trending,created_at,published_at';

const PUBLIC_VIDEO_SELECT =
  'id,uploader_id,uploader_guest_id,uploader_nickname,title,description,category_slug,thumbnail_url,thumbnail_r2_key,duration_seconds,view_count,status,visibility,is_featured,is_trending,created_at,published_at';

const DETAIL_VIDEO_SELECT_EXT =
  'id,uploader_id,uploader_guest_id,uploader_nickname,title,description,category_slug,tags,seo_title,seo_meta_description,is_short,likes_count,dislikes_count,comments_count,video_url,r2_object_key,thumbnail_url,thumbnail_r2_key,mime_type,file_size_bytes,duration_seconds,view_count,status,visibility,is_featured,is_trending,uploader_attestation_accepted,created_at,published_at,moderation_reason,moderated_by,moderated_at';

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

  // 0a. GET /api/videos/settings (Video Hub Player & Homepage SEO config)
  if (path === '/api/videos/settings' && request.method === 'GET') {
    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=120, stale-while-revalidate=60',
      'videosPublic',
      async () => {
        const result = await fetchPlatformSettingsRow(ctx);
        return videoJson({
          success: true,
          settings: result.settings,
          tablesAvailable: !result.tableMissing,
        });
      }
    );
  }

  // 0b. GET /api/videos/tags (Admin-managed tags)
  if (path === '/api/videos/tags' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=120, stale-while-revalidate=60',
      'videosPublic',
      async () => {
        try {
          const res = await supabaseServiceFetch(ctx, 'video_tags?select=slug,name,created_at&order=slug.asc');
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            if (isMissingRelationOrColumnError(res.status, errTxt, 'video_tags')) {
              return videoJson({ success: true, tags: [] as VideoTag[], tableMissing: true });
            }
            return videoJson({ success: false, error: 'Failed to load video tags.' }, 502);
          }
          const rows: any = await res.json().catch(() => []);
          const tags: VideoTag[] = Array.isArray(rows)
            ? rows.map((r) => ({
                slug: normalizeTaxonomySlug(r.slug),
                name:
                  typeof r.name === 'object' && r.name
                    ? r.name
                    : { en: String(r.slug || ''), bn: String(r.slug || '') },
                createdAt: typeof r.created_at === 'string' ? r.created_at : undefined,
              }))
            : [];
          return videoJson({ success: true, tags });
        } catch {
          return videoJson({ success: false, error: 'Network error fetching video tags.' }, 502);
        }
      }
    );
  }

  // 1. GET /api/videos/categories
  if (path === '/api/videos/categories' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=120, stale-while-revalidate=60',
      'videosPublic',
      async () => {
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
    );
  }

  // 2. GET /api/videos/creators
  if (path === '/api/videos/creators' && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=60, stale-while-revalidate=60',
      'videosPublic',
      async () => {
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
    );
  }

  // 3. GET /api/videos/ad-settings
  if (path === '/api/videos/ad-settings' && request.method === 'GET') {
    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=120, stale-while-revalidate=60',
      'videosPublic',
      async () => {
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
    );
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

    return runPublicAnonCache(
      request,
      ctx,
      'public, max-age=30, stale-while-revalidate=60',
      'videosPublic',
      async () => {
        const category = sanitizeText(url.searchParams.get('category'), 64).toLowerCase();
        const q = sanitizeText(url.searchParams.get('q'), 100);
        const tag = normalizeTaxonomySlug(url.searchParams.get('tag'));
        const shortsOnly = url.searchParams.get('shorts') === 'true' || category === 'shorts';
        const sort = sanitizeText(url.searchParams.get('sort'), 24).toLowerCase() || 'latest';
        const creator = sanitizeText(url.searchParams.get('creator'), 64);
        const rawLimit = Number(url.searchParams.get('limit') || 36);
        const rawOffset = Number(url.searchParams.get('offset') || 0);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(60, Math.round(rawLimit))) : 36;
        const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.round(rawOffset)) : 0;

        const buildQuery = (
          selectFields: string,
          opts: { includeVisibility: boolean; includeNicknameFilter: boolean; includeExtendedFilters: boolean }
        ): string => {
          const filters: string[] = ['status=eq.published'];
          if (opts.includeVisibility) filters.push('visibility=eq.public');
          if (category && category !== 'all' && category !== 'popular' && category !== 'newest' && category !== 'latest' && category !== 'shorts' && category !== 'top-rated') {
            if (category === 'trending') {
              filters.push('is_trending=eq.true');
            } else {
              filters.push(`category_slug=eq.${encodeURIComponent(category)}`);
            }
          }
          if (shortsOnly && opts.includeExtendedFilters) {
            filters.push('is_short=eq.true');
          }
          if (tag && opts.includeExtendedFilters) {
            filters.push(`tags=cs.${encodeURIComponent(`{${tag}}`)}`);
          }
          if (creator && opts.includeNicknameFilter) {
            filters.push(`uploader_nickname=ilike.${encodeURIComponent(creator)}`);
          }
          if (q) {
            const cleanPattern = q.replace(/[,()]/g, ' ').trim();
            if (cleanPattern) {
              const orParts = [
                `title.ilike.*${cleanPattern}*`,
                `description.ilike.*${cleanPattern}*`,
              ];
              if (opts.includeNicknameFilter) {
                orParts.push(`uploader_nickname.ilike.*${cleanPattern}*`);
              }
              filters.push(`or=(${orParts.map(encodeURIComponent).join(',')})`);
            }
          }
          let order = 'published_at.desc.nullslast,created_at.desc';
          if (sort === 'trending') {
            order = 'is_trending.desc,view_count.desc,created_at.desc';
          } else if (sort === 'popular') {
            order = 'view_count.desc,published_at.desc.nullslast,created_at.desc';
          } else if (sort === 'top_rated' || sort === 'top-rated') {
            order = opts.includeExtendedFilters
              ? 'likes_count.desc,view_count.desc,created_at.desc'
              : 'view_count.desc,created_at.desc';
          } else if (sort === 'featured') {
            order = 'is_featured.desc,view_count.desc,created_at.desc';
          }
          return `videos?${filters.join('&')}&select=${selectFields}&order=${order}&limit=${limit}&offset=${offset}`;
        };

        const r2Config = resolveVideoR2Config(ctx.env);
        try {
          let res = await supabaseServiceFetch(
            ctx,
            buildQuery(PUBLIC_VIDEO_SELECT_EXT, {
              includeVisibility: true,
              includeNicknameFilter: true,
              includeExtendedFilters: true,
            })
          );
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            if (
              isMissingRelationOrColumnError(res.status, errTxt, 'tags') ||
              isMissingRelationOrColumnError(res.status, errTxt, 'is_short') ||
              isMissingRelationOrColumnError(res.status, errTxt, 'likes_count') ||
              isMissingRelationOrColumnError(res.status, errTxt, 'seo_title')
            ) {
              res = await supabaseServiceFetch(
                ctx,
                buildQuery(PUBLIC_VIDEO_SELECT, {
                  includeVisibility: true,
                  includeNicknameFilter: true,
                  includeExtendedFilters: false,
                })
              );
            }
          }
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            if (
              isMissingRelationOrColumnError(res.status, errTxt, 'uploader_nickname') ||
              isMissingRelationOrColumnError(res.status, errTxt, 'visibility') ||
              isMissingRelationOrColumnError(res.status, errTxt, 'thumbnail_r2_key')
            ) {
              res = await supabaseServiceFetch(
                ctx,
                buildQuery(LEGACY_VIDEO_SELECT, {
                  includeVisibility: false,
                  includeNicknameFilter: false,
                  includeExtendedFilters: false,
                })
              );
            }
          }
          if (!res.ok) {
            return videoJson({ success: false, error: 'Failed to load published videos.' }, 502);
          }
          const rows: any = await res.json().catch(() => []);
          let videos = Array.isArray(rows)
            ? await Promise.all(rows.map((r) => mapVideoRow(r, { r2Config, includeSignedPlayback: false })))
            : [];
          if (tag) {
            videos = videos.filter((v) => Array.isArray(v.tags) && v.tags.includes(tag));
          }
          if (shortsOnly) {
            videos = videos.filter(
              (v) => v.isShort === true || (v.durationSeconds !== undefined && v.durationSeconds > 0 && v.durationSeconds <= 60)
            );
          }
          return videoJson({
            success: true,
            videos,
            pagination: { limit, offset, count: videos.length },
          });
        } catch {
          return videoJson({ success: false, error: 'Network error fetching videos.' }, 502);
        }
      }
    );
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

    const tags = normalizeTagList(formData.get('tags'));
    const rawIsShort = String(formData.get('isShort') || '').toLowerCase();
    const isShort = rawIsShort === 'true' || rawIsShort === '1' || (durationSeconds > 0 && durationSeconds <= 60);

    // Force initial pending_review status regardless of any spoofed body parameter
    const insertPayload: Record<string, any> = {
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
    if (tags.length > 0) insertPayload.tags = tags;
    if (isShort) insertPayload.is_short = true;

    try {
      let dbRes = await supabaseServiceFetch(ctx, 'videos', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(insertPayload),
      });

      if (!dbRes.ok) {
        const dbErrText = await dbRes.text().catch(() => '');
        if (
          isMissingRelationOrColumnError(dbRes.status, dbErrText, 'tags') ||
          isMissingRelationOrColumnError(dbRes.status, dbErrText, 'is_short')
        ) {
          delete insertPayload.tags;
          delete insertPayload.is_short;
          dbRes = await supabaseServiceFetch(ctx, 'videos', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify(insertPayload),
          });
        }
        if (!dbRes.ok) {
          const finalErrText = dbErrText || (await dbRes.text().catch(() => ''));
          // Roll back R2 objects immediately on DB failure
          await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: videoObjectKey });
          if (thumbObjectKey) {
            await deleteVideoObjectFromR2({ r2Binding, config: r2Check.config, objectKey: thumbObjectKey });
          }
          return videoJson(
            {
              success: false,
              error: `Database rejected video metadata persistence: ${finalErrText.slice(0, 140) || `HTTP ${dbRes.status}`}. Uploaded object rolled back.`,
            },
            502
          );
        }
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

  // 9b. GET /api/videos/:id/engagement (Real DB-backed reaction, favorite, comment & subscriber counts)
  const engagementMatch = path.match(/^\/api\/videos\/([^/]+)\/engagement$/);
  if (engagementMatch && request.method === 'GET') {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) {
      return getVideoDbMissingResponse();
    }
    const videoId = decodeURIComponent(engagementMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) {
      return videoJson({ success: false, error: 'Video not found.' }, 404);
    }

    let actorKey: string | null = null;
    if (request.headers.get('Authorization')?.startsWith('Bearer ')) {
      const authRes = await ctx.authenticateRequest(request, url);
      if (!('errorResponse' in authRes)) {
        actorKey = `${authRes.isGuestCaller ? 'guest' : 'user'}:${authRes.verifiedUserId}`;
      }
    }

    const summary: VideoEngagementSummary = {
      likesCount: 0,
      dislikesCount: 0,
      favoritesCount: 0,
      commentsCount: 0,
      creatorSubscribersCount: 0,
      viewerReaction: null,
      viewerFavorited: false,
      viewerSubscribed: false,
      tablesAvailable: true,
    };

    try {
      const vidRes = await supabaseServiceFetch(
        ctx,
        `videos?id=eq.${encodeURIComponent(videoId)}&select=id,uploader_nickname`
      );
      const vidRows: any = vidRes.ok ? await vidRes.json().catch(() => []) : [];
      const creatorNickname = sanitizeText(vidRows?.[0]?.uploader_nickname || '', 64);
      const creatorKey = creatorNickname.toLowerCase();

      const [reactRes, favRes, commRes, subRes] = await Promise.all([
        supabaseServiceFetch(ctx, `video_reactions?video_id=eq.${encodeURIComponent(videoId)}&select=actor_key,reaction`),
        supabaseServiceFetch(ctx, `video_favorites?video_id=eq.${encodeURIComponent(videoId)}&select=actor_key`),
        supabaseServiceFetch(ctx, `video_comments?video_id=eq.${encodeURIComponent(videoId)}&status=eq.published&select=id`),
        creatorKey
          ? supabaseServiceFetch(ctx, `creator_subscriptions?creator_key=eq.${encodeURIComponent(creatorKey)}&select=subscriber_key`)
          : Promise.resolve(new Response('[]', { status: 200 })),
      ]);

      for (const r of [reactRes, favRes, commRes, subRes]) {
        if (!r.ok) {
          const txt = await r.clone().text().catch(() => '');
          if (isMissingRelationOrColumnError(r.status, txt, 'video_')) {
            summary.tablesAvailable = false;
          }
        }
      }

      if (reactRes.ok) {
        const rows: any = await reactRes.json().catch(() => []);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (row.reaction === 'like') summary.likesCount += 1;
            else if (row.reaction === 'dislike') summary.dislikesCount += 1;
            if (actorKey && row.actor_key === actorKey) {
              summary.viewerReaction = row.reaction === 'like' ? 'like' : row.reaction === 'dislike' ? 'dislike' : null;
            }
          }
        }
      }

      if (favRes.ok) {
        const rows: any = await favRes.json().catch(() => []);
        if (Array.isArray(rows)) {
          summary.favoritesCount = rows.length;
          if (actorKey) {
            summary.viewerFavorited = rows.some((r: any) => r.actor_key === actorKey);
          }
        }
      }

      if (commRes.ok) {
        const rows: any = await commRes.json().catch(() => []);
        if (Array.isArray(rows)) summary.commentsCount = rows.length;
      }

      if (subRes.ok) {
        const rows: any = await subRes.json().catch(() => []);
        if (Array.isArray(rows)) {
          summary.creatorSubscribersCount = rows.length;
          if (actorKey) {
            summary.viewerSubscribed = rows.some((r: any) => r.subscriber_key === actorKey);
          }
        }
      }

      return videoJson({ success: true, engagement: summary });
    } catch {
      summary.tablesAvailable = false;
      return videoJson({ success: true, engagement: summary });
    }
  }

  // 9c. POST /api/videos/:id/reaction (Like / Dislike toggle)
  const reactionMatch = path.match(/^\/api\/videos\/([^/]+)\/reaction$/);
  if (reactionMatch && request.method === 'POST') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) return authRes.errorResponse;
    const standingBlock = await ctx.enforceActiveAccountStanding(authRes.verifiedUserId, authRes.isGuestCaller, 'all');
    if (standingBlock) return standingBlock;
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) return getVideoDbMissingResponse();

    const videoId = decodeURIComponent(reactionMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) return videoJson({ success: false, error: 'Video not found.' }, 404);

    const body: any = await request.json().catch(() => ({}));
    const action = sanitizeText(body?.reaction, 16).toLowerCase();
    if (!['like', 'dislike', 'clear'].includes(action)) {
      return videoJson({ success: false, error: 'Invalid reaction action.' }, 400);
    }

    const actorKey = `${authRes.isGuestCaller ? 'guest' : 'user'}:${authRes.verifiedUserId}`;
    try {
      const existingRes = await supabaseServiceFetch(
        ctx,
        `video_reactions?video_id=eq.${encodeURIComponent(videoId)}&actor_key=eq.${encodeURIComponent(actorKey)}&select=id,reaction`
      );
      if (!existingRes.ok) {
        const txt = await existingRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(existingRes.status, txt, 'video_reactions')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: 'Video reactions table not initialized yet.',
            },
            503
          );
        }
        return videoJson({ success: false, error: 'Failed to load reaction state.' }, 502);
      }

      const existingRows: any = await existingRes.json().catch(() => []);
      const existing = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
      let viewerReaction: 'like' | 'dislike' | null = null;

      if (action === 'clear' || (existing && existing.reaction === action)) {
        await supabaseServiceFetch(
          ctx,
          `video_reactions?video_id=eq.${encodeURIComponent(videoId)}&actor_key=eq.${encodeURIComponent(actorKey)}`,
          { method: 'DELETE' }
        );
        viewerReaction = null;
      } else if (existing) {
        await supabaseServiceFetch(
          ctx,
          `video_reactions?video_id=eq.${encodeURIComponent(videoId)}&actor_key=eq.${encodeURIComponent(actorKey)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ reaction: action, updated_at: new Date().toISOString() }),
          }
        );
        viewerReaction = action as 'like' | 'dislike';
      } else {
        await supabaseServiceFetch(ctx, 'video_reactions', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            video_id: videoId,
            actor_key: actorKey,
            user_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
            guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
            reaction: action,
          }),
        });
        viewerReaction = action as 'like' | 'dislike';
      }

      const countRes = await supabaseServiceFetch(
        ctx,
        `video_reactions?video_id=eq.${encodeURIComponent(videoId)}&select=reaction`
      );
      const countRows: any = countRes.ok ? await countRes.json().catch(() => []) : [];
      const likesCount = Array.isArray(countRows) ? countRows.filter((r: any) => r.reaction === 'like').length : 0;
      const dislikesCount = Array.isArray(countRows) ? countRows.filter((r: any) => r.reaction === 'dislike').length : 0;

      await supabaseServiceFetch(ctx, `videos?id=eq.${encodeURIComponent(videoId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ likes_count: likesCount, dislikes_count: dislikesCount }),
      }).catch(() => {});

      return videoJson({ success: true, likesCount, dislikesCount, viewerReaction });
    } catch {
      return videoJson({ success: false, error: 'Failed to update video reaction.' }, 502);
    }
  }

  // 9d. POST /api/videos/:id/favorite (Toggle favorite)
  const favoriteMatch = path.match(/^\/api\/videos\/([^/]+)\/favorite$/);
  if (favoriteMatch && request.method === 'POST') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) return authRes.errorResponse;
    const standingBlock = await ctx.enforceActiveAccountStanding(authRes.verifiedUserId, authRes.isGuestCaller, 'all');
    if (standingBlock) return standingBlock;
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) return getVideoDbMissingResponse();

    const videoId = decodeURIComponent(favoriteMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) return videoJson({ success: false, error: 'Video not found.' }, 404);

    const actorKey = `${authRes.isGuestCaller ? 'guest' : 'user'}:${authRes.verifiedUserId}`;
    try {
      const checkRes = await supabaseServiceFetch(
        ctx,
        `video_favorites?video_id=eq.${encodeURIComponent(videoId)}&actor_key=eq.${encodeURIComponent(actorKey)}&select=id`
      );
      if (!checkRes.ok) {
        const txt = await checkRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(checkRes.status, txt, 'video_favorites')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: 'Video favorites table not initialized yet.',
            },
            503
          );
        }
        return videoJson({ success: false, error: 'Failed to check favorites.' }, 502);
      }

      const existingRows: any = await checkRes.json().catch(() => []);
      const currentlyFavorited = Array.isArray(existingRows) && existingRows.length > 0;
      if (currentlyFavorited) {
        await supabaseServiceFetch(
          ctx,
          `video_favorites?video_id=eq.${encodeURIComponent(videoId)}&actor_key=eq.${encodeURIComponent(actorKey)}`,
          { method: 'DELETE' }
        );
      } else {
        await supabaseServiceFetch(ctx, 'video_favorites', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            video_id: videoId,
            actor_key: actorKey,
            user_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
            guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
          }),
        });
      }

      const allRes = await supabaseServiceFetch(
        ctx,
        `video_favorites?video_id=eq.${encodeURIComponent(videoId)}&select=id`
      );
      const allRows: any = allRes.ok ? await allRes.json().catch(() => []) : [];
      const favoritesCount = Array.isArray(allRows) ? allRows.length : 0;

      return videoJson({
        success: true,
        viewerFavorited: !currentlyFavorited,
        favoritesCount,
      });
    } catch {
      return videoJson({ success: false, error: 'Failed to update favorite state.' }, 502);
    }
  }

  // 9e. GET & POST /api/videos/:id/comments
  const commentsMatch = path.match(/^\/api\/videos\/([^/]+)\/comments$/);
  if (commentsMatch) {
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) return getVideoDbMissingResponse();
    const videoId = decodeURIComponent(commentsMatch[1]).trim();
    if (!UUID_REGEX.test(videoId)) return videoJson({ success: false, error: 'Video not found.' }, 404);

    if (request.method === 'GET') {
      try {
        const res = await supabaseServiceFetch(
          ctx,
          `video_comments?video_id=eq.${encodeURIComponent(videoId)}&status=eq.published&select=id,video_id,author_nickname,author_avatar,body,created_at&order=created_at.desc&limit=100`
        );
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          if (isMissingRelationOrColumnError(res.status, txt, 'video_comments')) {
            return videoJson({ success: true, comments: [] as VideoComment[], tableMissing: true });
          }
          return videoJson({ success: false, error: 'Failed to load comments.' }, 502);
        }
        const rows: any = await res.json().catch(() => []);
        const comments: VideoComment[] = Array.isArray(rows)
          ? rows.map((r) => ({
              id: String(r.id),
              videoId: String(r.video_id || videoId),
              authorNickname: String(r.author_nickname || 'Member'),
              authorAvatar: typeof r.author_avatar === 'string' ? r.author_avatar : undefined,
              body: String(r.body || ''),
              createdAt: String(r.created_at || new Date().toISOString()),
            }))
          : [];
        return videoJson({ success: true, comments });
      } catch {
        return videoJson({ success: false, error: 'Network error loading comments.' }, 502);
      }
    }

    if (request.method === 'POST') {
      const authRes = await ctx.authenticateRequest(request, url);
      if ('errorResponse' in authRes) return authRes.errorResponse;
      const standingBlock = await ctx.enforceActiveAccountStanding(authRes.verifiedUserId, authRes.isGuestCaller, 'all');
      if (standingBlock) return standingBlock;

      const body: any = await request.json().catch(() => null);
      const commentBody = sanitizeText(body?.body, 800);
      if (!commentBody || commentBody.length < 2) {
        return videoJson({ success: false, error: 'Comment must be at least 2 characters.' }, 400);
      }

      let authorNickname = authRes.guestSession?.nickname || 'Community Member';
      let authorAvatar = authRes.guestSession?.avatar || '👤';
      if (!authRes.isGuestCaller) {
        const profRes = await supabaseServiceFetch(
          ctx,
          `profiles?id=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=nickname,avatar_url`
        );
        if (profRes.ok) {
          const rows: any = await profRes.json().catch(() => []);
          if (Array.isArray(rows) && rows[0]) {
            authorNickname = sanitizeText(rows[0].nickname, 64) || authorNickname;
            authorAvatar = typeof rows[0].avatar_url === 'string' && rows[0].avatar_url ? rows[0].avatar_url : authorAvatar;
          }
        }
      }

      const insertRes = await supabaseServiceFetch(ctx, 'video_comments', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          video_id: videoId,
          author_user_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
          author_guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
          author_nickname: authorNickname,
          author_avatar: authorAvatar,
          body: commentBody,
          status: 'published',
        }),
      });

      if (!insertRes.ok) {
        const txt = await insertRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(insertRes.status, txt, 'video_comments')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: 'Comments table not initialized yet.',
            },
            503
          );
        }
        return videoJson({ success: false, error: 'Failed to publish comment.' }, 502);
      }

      const createdRows: any = await insertRes.json().catch(() => []);
      const row = Array.isArray(createdRows) && createdRows[0] ? createdRows[0] : {};
      const countRes = await supabaseServiceFetch(
        ctx,
        `video_comments?video_id=eq.${encodeURIComponent(videoId)}&status=eq.published&select=id`
      );
      const allComments: any = countRes.ok ? await countRes.json().catch(() => []) : [];
      const commentsCount = Array.isArray(allComments) ? allComments.length : 1;
      await supabaseServiceFetch(ctx, `videos?id=eq.${encodeURIComponent(videoId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ comments_count: commentsCount }),
      }).catch(() => {});

      return videoJson(
        {
          success: true,
          commentsCount,
          comment: {
            id: String(row.id || crypto.randomUUID()),
            videoId,
            authorNickname,
            authorAvatar,
            body: commentBody,
            createdAt: String(row.created_at || new Date().toISOString()),
          } as VideoComment,
        },
        201
      );
    }
  }

  // 9f. POST /api/videos/creator/:slug/subscribe (Creator follow/subscribe toggle)
  const subscribeMatch = path.match(/^\/api\/videos\/creator\/([^/]+)\/subscribe$/);
  if (subscribeMatch && request.method === 'POST') {
    const authRes = await ctx.authenticateRequest(request, url);
    if ('errorResponse' in authRes) return authRes.errorResponse;
    const standingBlock = await ctx.enforceActiveAccountStanding(authRes.verifiedUserId, authRes.isGuestCaller, 'all');
    if (standingBlock) return standingBlock;
    if (!ctx.baseSupabaseUrl || !ctx.supabaseServiceKey) return getVideoDbMissingResponse();

    const creatorNickname = sanitizeText(decodeURIComponent(subscribeMatch[1]), 64);
    const creatorKey = creatorNickname.toLowerCase();
    if (!creatorKey) return videoJson({ success: false, error: 'Creator identifier required.' }, 400);

    const subscriberKey = `${authRes.isGuestCaller ? 'guest' : 'user'}:${authRes.verifiedUserId}`;
    try {
      const checkRes = await supabaseServiceFetch(
        ctx,
        `creator_subscriptions?creator_key=eq.${encodeURIComponent(creatorKey)}&subscriber_key=eq.${encodeURIComponent(subscriberKey)}&select=id`
      );
      if (!checkRes.ok) {
        const txt = await checkRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(checkRes.status, txt, 'creator_subscriptions')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: 'Subscriptions table not initialized yet.',
            },
            503
          );
        }
        return videoJson({ success: false, error: 'Failed to update subscription.' }, 502);
      }
      const existingRows: any = await checkRes.json().catch(() => []);
      const isSub = Array.isArray(existingRows) && existingRows.length > 0;
      if (isSub) {
        await supabaseServiceFetch(
          ctx,
          `creator_subscriptions?creator_key=eq.${encodeURIComponent(creatorKey)}&subscriber_key=eq.${encodeURIComponent(subscriberKey)}`,
          { method: 'DELETE' }
        );
      } else {
        await supabaseServiceFetch(ctx, 'creator_subscriptions', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            creator_key: creatorKey,
            creator_nickname: creatorNickname,
            subscriber_key: subscriberKey,
            subscriber_user_id: authRes.isGuestCaller ? null : authRes.verifiedUserId,
            subscriber_guest_id: authRes.isGuestCaller ? authRes.verifiedUserId : null,
          }),
        });
      }
      const allRes = await supabaseServiceFetch(
        ctx,
        `creator_subscriptions?creator_key=eq.${encodeURIComponent(creatorKey)}&select=id`
      );
      const allRows: any = allRes.ok ? await allRes.json().catch(() => []) : [];
      return videoJson({
        success: true,
        subscribed: !isSub,
        subscribersCount: Array.isArray(allRows) ? allRows.length : 0,
      });
    } catch {
      return videoJson({ success: false, error: 'Failed to update creator subscription.' }, 502);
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
        `videos?id=eq.${encodeURIComponent(videoId)}&select=${DETAIL_VIDEO_SELECT_EXT}`
      );
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (
          isMissingRelationOrColumnError(res.status, errTxt, 'tags') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'seo_title') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'is_short') ||
          isMissingRelationOrColumnError(res.status, errTxt, 'likes_count')
        ) {
          res = await supabaseServiceFetch(
            ctx,
            `videos?id=eq.${encodeURIComponent(videoId)}&select=${DETAIL_VIDEO_SELECT}`
          );
        }
      }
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

  // 7b. ADMIN PLATFORM SETTINGS (Player Settings + Video Homepage SEO — strictly isolated from Community)
  if (normalizedAdminPath === '/api/admin/videos/platform-settings') {
    if (request.method === 'GET') {
      const result = await fetchPlatformSettingsRow(adminCtx);
      return videoJson(
        {
          success: true,
          settings: result.settings,
          migrationRequired: Boolean(result.tableMissing),
          migrationFile: result.tableMissing ? VIDEO_PLATFORM_MIGRATION_FILE : undefined,
        },
        200,
        adminCtx.noStoreHeaders
      );
    }

    if (request.method === 'POST' || request.method === 'PATCH') {
      const body: any = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') {
        return videoJson({ success: false, error: 'Invalid settings payload.' }, 400, adminCtx.noStoreHeaders);
      }

      const currentRes = await fetchPlatformSettingsRow(adminCtx);
      const current = currentRes.settings;

      const payload = {
        id: 1,
        playback_speed_enabled:
          body.playbackSpeedEnabled !== undefined ? Boolean(body.playbackSpeedEnabled) : current.playbackSpeedEnabled,
        pip_enabled: body.pipEnabled !== undefined ? Boolean(body.pipEnabled) : current.pipEnabled,
        keyboard_shortcuts_enabled:
          body.keyboardShortcutsEnabled !== undefined
            ? Boolean(body.keyboardShortcutsEnabled)
            : current.keyboardShortcutsEnabled,
        double_tap_seek_enabled:
          body.doubleTapSeekEnabled !== undefined ? Boolean(body.doubleTapSeekEnabled) : current.doubleTapSeekEnabled,
        auto_play_next: body.autoPlayNext !== undefined ? Boolean(body.autoPlayNext) : current.autoPlayNext,
        hero_h1:
          typeof body.heroH1 === 'string' && body.heroH1.trim().length > 0
            ? sanitizeText(body.heroH1, 160)
            : current.heroH1,
        hero_description:
          typeof body.heroDescription === 'string' && body.heroDescription.trim().length > 0
            ? sanitizeText(body.heroDescription, 500)
            : current.heroDescription,
        hero_cta_label:
          typeof body.heroCtaLabel === 'string' && body.heroCtaLabel.trim().length > 0
            ? sanitizeText(body.heroCtaLabel, 48)
            : current.heroCtaLabel,
        seo_title:
          typeof body.seoTitle === 'string' && body.seoTitle.trim().length > 0
            ? sanitizeText(body.seoTitle, 160)
            : current.seoTitle,
        seo_meta_description:
          typeof body.seoMetaDescription === 'string' && body.seoMetaDescription.trim().length > 0
            ? sanitizeText(body.seoMetaDescription, 320)
            : current.seoMetaDescription,
        updated_by: adminCtx.verifiedAdminUsername,
        updated_at: new Date().toISOString(),
      };

      const saveRes = await supabaseServiceFetch(adminCtx, 'video_platform_settings', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(payload),
      });

      if (!saveRes.ok) {
        const errTxt = await saveRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(saveRes.status, errTxt, 'video_platform_settings')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: `Apply ${VIDEO_PLATFORM_MIGRATION_FILE} before saving Video Platform settings.`,
            },
            503,
            adminCtx.noStoreHeaders
          );
        }
        return videoJson(
          { success: false, error: `Failed to save Video Platform settings (HTTP ${saveRes.status}).` },
          502,
          adminCtx.noStoreHeaders
        );
      }

      const auditRes = await recordAudit('update_video_platform_settings', 'video_platform_settings', '1', {
        playbackSpeedEnabled: payload.playback_speed_enabled,
        pipEnabled: payload.pip_enabled,
        keyboardShortcutsEnabled: payload.keyboard_shortcuts_enabled,
        doubleTapSeekEnabled: payload.double_tap_seek_enabled,
        autoPlayNext: payload.auto_play_next,
        seoTitle: payload.seo_title,
        heroH1: payload.hero_h1,
      });
      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'Video Platform settings saved but Admin audit log write failed.',
        });
      }

      const rows: any = await saveRes.json().catch(() => []);
      return videoJson(
        {
          success: true,
          auditRecorded: true,
          settings: normalizePlatformSettingsRow(Array.isArray(rows) && rows[0] ? rows[0] : payload),
        },
        200,
        adminCtx.noStoreHeaders
      );
    }
  }

  // 7c. ADMIN CATEGORY MANAGEMENT CRUD (Safe Deletion Reassigns Videos — NEVER Deletes Videos)
  if (normalizedAdminPath === '/api/admin/videos/categories') {
    if (request.method === 'GET') {
      const res = await supabaseServiceFetch(adminCtx, 'video_categories?select=slug,name,description,icon,created_at&order=slug.asc');
      if (!res.ok) {
        return videoJson({ success: false, error: 'Failed to load categories.' }, 502, adminCtx.noStoreHeaders);
      }
      const rows: any = await res.json().catch(() => []);
      return videoJson({ success: true, categories: Array.isArray(rows) ? rows : [] }, 200, adminCtx.noStoreHeaders);
    }

    if (request.method === 'POST') {
      const body: any = await request.json().catch(() => null);
      const nameEn = sanitizeText(body?.nameEn || body?.name?.en || body?.label, 64);
      const nameBn = sanitizeText(body?.nameBn || body?.name?.bn || nameEn, 64) || nameEn;
      const descEn = sanitizeText(body?.descriptionEn || body?.description?.en, 240);
      const descBn = sanitizeText(body?.descriptionBn || body?.description?.bn || descEn, 240);
      const icon = sanitizeText(body?.icon, 12) || '🎬';
      const slug = normalizeTaxonomySlug(body?.slug || nameEn);

      if (!slug || slug.length < 2 || !nameEn) {
        return videoJson({ success: false, error: 'Category slug and English name are required.' }, 400, adminCtx.noStoreHeaders);
      }

      const dupRes = await supabaseServiceFetch(adminCtx, `video_categories?slug=eq.${encodeURIComponent(slug)}&select=slug`);
      const dupRows: any = dupRes.ok ? await dupRes.json().catch(() => []) : [];
      if (Array.isArray(dupRows) && dupRows.length > 0) {
        return videoJson({ success: false, error: `Category slug "${slug}" already exists.` }, 409, adminCtx.noStoreHeaders);
      }

      const insertRes = await supabaseServiceFetch(adminCtx, 'video_categories', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          slug,
          name: { en: nameEn, bn: nameBn },
          description: { en: descEn || `${nameEn} community videos`, bn: descBn || `${nameBn} ভিডিও` },
          icon,
        }),
      });
      if (!insertRes.ok) {
        return videoJson({ success: false, error: 'Failed to create video category.' }, 502, adminCtx.noStoreHeaders);
      }

      const auditRes = await recordAudit('create_video_category', 'video_category', slug, { nameEn, nameBn, icon });
      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'Video category created but audit log write failed.',
        });
      }

      const created: any = await insertRes.json().catch(() => []);
      return videoJson(
        { success: true, auditRecorded: true, category: Array.isArray(created) && created[0] ? created[0] : { slug, name: { en: nameEn, bn: nameBn }, description: { en: descEn, bn: descBn }, icon } },
        201,
        adminCtx.noStoreHeaders
      );
    }
  }

  const categoryItemMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/categories\/([^/]+)$/);
  if (categoryItemMatch) {
    const slug = normalizeTaxonomySlug(decodeURIComponent(categoryItemMatch[1]));
    if (!slug) {
      return videoJson({ success: false, error: 'Invalid category slug.' }, 400, adminCtx.noStoreHeaders);
    }

    if (request.method === 'PATCH') {
      const body: any = await request.json().catch(() => ({}));
      const updates: Record<string, any> = {};
      if (body.nameEn || body.nameBn || body.name) {
        const en = sanitizeText(body.nameEn || body.name?.en, 64);
        const bn = sanitizeText(body.nameBn || body.name?.bn || en, 64) || en;
        if (en) updates.name = { en, bn };
      }
      if (body.descriptionEn !== undefined || body.descriptionBn !== undefined || body.description) {
        const en = sanitizeText(body.descriptionEn ?? body.description?.en, 240);
        const bn = sanitizeText(body.descriptionBn ?? body.description?.bn ?? en, 240);
        updates.description = { en, bn };
      }
      if (typeof body.icon === 'string' && body.icon.trim()) {
        updates.icon = sanitizeText(body.icon, 12);
      }
      if (Object.keys(updates).length === 0) {
        return videoJson({ success: false, error: 'No category changes provided.' }, 400, adminCtx.noStoreHeaders);
      }
      const patchRes = await supabaseServiceFetch(adminCtx, `video_categories?slug=eq.${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(updates),
      });
      if (!patchRes.ok) {
        return videoJson({ success: false, error: 'Failed to update category.' }, 502, adminCtx.noStoreHeaders);
      }
      const rows: any = await patchRes.json().catch(() => []);
      if (!Array.isArray(rows) || rows.length === 0) {
        return videoJson({ success: false, error: 'Category not found.' }, 404, adminCtx.noStoreHeaders);
      }
      const auditRes = await recordAudit('update_video_category', 'video_category', slug, updates);
      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'Category updated but audit log failed.',
        });
      }
      return videoJson({ success: true, auditRecorded: true, category: rows[0] }, 200, adminCtx.noStoreHeaders);
    }

    if (request.method === 'DELETE') {
      if (slug === 'entertainment') {
        return videoJson(
          { success: false, error: 'The default "entertainment" fallback category cannot be deleted.' },
          400,
          adminCtx.noStoreHeaders
        );
      }
      const reassignTo = normalizeTaxonomySlug(url.searchParams.get('reassignTo')) || 'entertainment';
      if (reassignTo === slug) {
        return videoJson(
          { success: false, error: 'Replacement category must be different from deleted category.' },
          400,
          adminCtx.noStoreHeaders
        );
      }

      // Verify fallback category exists before reassigning
      const fallbackCheck = await supabaseServiceFetch(adminCtx, `video_categories?slug=eq.${encodeURIComponent(reassignTo)}&select=slug`);
      const fallbackRows: any = fallbackCheck.ok ? await fallbackCheck.json().catch(() => []) : [];
      if (!Array.isArray(fallbackRows) || fallbackRows.length === 0) {
        return videoJson(
          { success: false, error: `Target fallback category "${reassignTo}" does not exist.` },
          400,
          adminCtx.noStoreHeaders
        );
      }

      // Safely reassign any associated videos BEFORE deleting the category so ZERO videos are deleted or orphaned
      const affectedRes = await supabaseServiceFetch(adminCtx, `videos?category_slug=eq.${encodeURIComponent(slug)}&select=id`);
      const affectedRows: any = affectedRes.ok ? await affectedRes.json().catch(() => []) : [];
      if (Array.isArray(affectedRows) && affectedRows.length > 0) {
        const reassignRes = await supabaseServiceFetch(adminCtx, `videos?category_slug=eq.${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ category_slug: reassignTo, updated_at: new Date().toISOString() }),
        });
        if (!reassignRes.ok) {
          return videoJson(
            { success: false, error: 'Failed to reassign videos before deleting category. No videos deleted.' },
            502,
            adminCtx.noStoreHeaders
          );
        }
      }

      const delRes = await supabaseServiceFetch(adminCtx, `video_categories?slug=eq.${encodeURIComponent(slug)}`, {
        method: 'DELETE',
      });
      if (!delRes.ok) {
        return videoJson({ success: false, error: 'Failed to delete category.' }, 502, adminCtx.noStoreHeaders);
      }

      const auditRes = await recordAudit('delete_video_category', 'video_category', slug, {
        reassignedTo: reassignTo,
        reassignedVideosCount: Array.isArray(affectedRows) ? affectedRows.length : 0,
      });
      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'Category deleted after reassigning videos, but audit log write failed.',
        });
      }

      return videoJson(
        {
          success: true,
          auditRecorded: true,
          deletedSlug: slug,
          reassignedTo: reassignTo,
          reassignedVideosCount: Array.isArray(affectedRows) ? affectedRows.length : 0,
        },
        200,
        adminCtx.noStoreHeaders
      );
    }
  }

  // 7d. ADMIN TAG MANAGEMENT CRUD (Safe Deletion Unlinks Tag — NEVER Deletes Videos)
  if (normalizedAdminPath === '/api/admin/videos/tags') {
    if (request.method === 'GET') {
      const res = await supabaseServiceFetch(adminCtx, 'video_tags?select=slug,name,created_by,created_at&order=slug.asc');
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        if (isMissingRelationOrColumnError(res.status, txt, 'video_tags')) {
          return videoJson(
            {
              success: true,
              tags: [],
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
            },
            200,
            adminCtx.noStoreHeaders
          );
        }
        return videoJson({ success: false, error: 'Failed to load tags.' }, 502, adminCtx.noStoreHeaders);
      }
      const rows: any = await res.json().catch(() => []);
      return videoJson({ success: true, tags: Array.isArray(rows) ? rows : [] }, 200, adminCtx.noStoreHeaders);
    }

    if (request.method === 'POST') {
      const body: any = await request.json().catch(() => null);
      const nameEn = sanitizeText(body?.nameEn || body?.name?.en || body?.slug, 48).replace(/^#+/, '');
      const nameBn = sanitizeText(body?.nameBn || body?.name?.bn || nameEn, 48) || nameEn;
      const slug = normalizeTaxonomySlug(body?.slug || nameEn);
      if (!slug || slug.length < 2) {
        return videoJson({ success: false, error: 'Tag slug must be at least 2 characters.' }, 400, adminCtx.noStoreHeaders);
      }

      const dupRes = await supabaseServiceFetch(adminCtx, `video_tags?slug=eq.${encodeURIComponent(slug)}&select=slug`);
      if (!dupRes.ok) {
        const txt = await dupRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(dupRes.status, txt, 'video_tags')) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: `Apply ${VIDEO_PLATFORM_MIGRATION_FILE} before creating tags.`,
            },
            503,
            adminCtx.noStoreHeaders
          );
        }
      }
      const dupRows: any = dupRes.ok ? await dupRes.json().catch(() => []) : [];
      if (Array.isArray(dupRows) && dupRows.length > 0) {
        return videoJson({ success: false, error: `Tag "#${slug}" already exists.` }, 409, adminCtx.noStoreHeaders);
      }

      const insertRes = await supabaseServiceFetch(adminCtx, 'video_tags', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          slug,
          name: { en: nameEn || slug, bn: nameBn || nameEn || slug },
          created_by: adminCtx.verifiedAdminUsername,
        }),
      });
      if (!insertRes.ok) {
        return videoJson({ success: false, error: 'Failed to create video tag.' }, 502, adminCtx.noStoreHeaders);
      }
      const auditRes = await recordAudit('create_video_tag', 'video_tag', slug, { nameEn, nameBn });
      if (!auditRes.ok) {
        return buildAuditFailureResponse(auditRes, {
          rolledBack: false,
          mutationApplied: true,
          partialAction: 'Tag created but audit log write failed.',
        });
      }
      const rows: any = await insertRes.json().catch(() => []);
      return videoJson(
        { success: true, auditRecorded: true, tag: Array.isArray(rows) && rows[0] ? rows[0] : { slug, name: { en: nameEn || slug, bn: nameBn || slug } } },
        201,
        adminCtx.noStoreHeaders
      );
    }
  }

  const tagItemMatch = normalizedAdminPath.match(/^\/api\/admin\/videos\/tags\/([^/]+)$/);
  if (tagItemMatch && request.method === 'DELETE') {
    const slug = normalizeTaxonomySlug(decodeURIComponent(tagItemMatch[1]));
    if (!slug) {
      return videoJson({ success: false, error: 'Invalid tag slug.' }, 400, adminCtx.noStoreHeaders);
    }

    // Remove tag reference from existing videos cleanly without deleting videos
    const taggedRes = await supabaseServiceFetch(adminCtx, `videos?tags=cs.${encodeURIComponent(`{${slug}}`)}&select=id,tags`);
    if (taggedRes.ok) {
      const taggedRows: any = await taggedRes.json().catch(() => []);
      if (Array.isArray(taggedRows)) {
        for (const v of taggedRows) {
          const nextTags = normalizeTagList(v.tags).filter((t) => t !== slug);
          await supabaseServiceFetch(adminCtx, `videos?id=eq.${encodeURIComponent(v.id)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ tags: nextTags, updated_at: new Date().toISOString() }),
          }).catch(() => {});
        }
      }
    }

    const delRes = await supabaseServiceFetch(adminCtx, `video_tags?slug=eq.${encodeURIComponent(slug)}`, {
      method: 'DELETE',
    });
    if (!delRes.ok) {
      return videoJson({ success: false, error: 'Failed to delete tag.' }, 502, adminCtx.noStoreHeaders);
    }
    const auditRes = await recordAudit('delete_video_tag', 'video_tag', slug, { action: 'unlinked_and_deleted' });
    if (!auditRes.ok) {
      return buildAuditFailureResponse(auditRes, {
        rolledBack: false,
        mutationApplied: true,
        partialAction: 'Tag deleted but audit log write failed.',
      });
    }
    return videoJson({ success: true, auditRecorded: true, deletedSlug: slug }, 200, adminCtx.noStoreHeaders);
  }

  // 8. PATCH /api/admin/videos/:id (Complete Admin Edit Modal Backend)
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

    const nowIso = new Date().toISOString();
    const updates: Record<string, any> = { updated_at: nowIso };
    if (body.isFeatured !== undefined) updates.is_featured = Boolean(body.isFeatured);
    if (body.isTrending !== undefined) updates.is_trending = Boolean(body.isTrending);
    if (body.isShort !== undefined) updates.is_short = Boolean(body.isShort);
    if (typeof body.visibility === 'string' && ALLOWED_VISIBILITIES.has(body.visibility)) {
      updates.visibility = body.visibility;
    }
    if (typeof body.status === 'string' && ALLOWED_VIDEO_STATUSES.has(body.status)) {
      updates.status = body.status;
      if (body.status === 'published') {
        updates.published_at = nowIso;
        updates.moderated_by = adminCtx.verifiedAdminUsername;
        updates.moderated_at = nowIso;
      } else if (body.status === 'takedown') {
        updates.is_featured = false;
        updates.is_trending = false;
      }
    }
    if (typeof body.title === 'string' && body.title.trim().length >= 3) {
      updates.title = sanitizeText(body.title, 128);
    }
    if (typeof body.description === 'string') {
      updates.description = sanitizeText(body.description, 2000);
    }
    if (typeof body.seoTitle === 'string') {
      updates.seo_title = sanitizeText(body.seoTitle, 160) || null;
    }
    if (typeof body.seoMetaDescription === 'string') {
      updates.seo_meta_description = sanitizeText(body.seoMetaDescription, 320) || null;
    }
    if (body.tags !== undefined) {
      updates.tags = normalizeTagList(body.tags);
    }
    if (typeof body.categorySlug === 'string' && body.categorySlug.trim().length > 0) {
      const cleanCat = normalizeTaxonomySlug(body.categorySlug);
      const catCheck = await supabaseServiceFetch(adminCtx, `video_categories?slug=eq.${encodeURIComponent(cleanCat)}&select=slug`);
      const catRows: any = catCheck.ok ? await catCheck.json().catch(() => []) : [];
      if (Array.isArray(catRows) && catRows.length === 0) {
        return videoJson({ success: false, error: `Selected category "${cleanCat}" does not exist.` }, 400, adminCtx.noStoreHeaders);
      }
      updates.category_slug = cleanCat;
    }

    let patchRes = await supabaseServiceFetch(
      adminCtx,
      `videos?id=eq.${encodeURIComponent(videoId)}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(updates),
      }
    );
    if (!patchRes.ok) {
      const errTxt = await patchRes.text().catch(() => '');
      const extendedEdited =
        updates.tags !== undefined ||
        updates.seo_title !== undefined ||
        updates.seo_meta_description !== undefined ||
        updates.is_short !== undefined;
      if (
        isMissingRelationOrColumnError(patchRes.status, errTxt, 'tags') ||
        isMissingRelationOrColumnError(patchRes.status, errTxt, 'seo_title') ||
        isMissingRelationOrColumnError(patchRes.status, errTxt, 'is_short')
      ) {
        if (extendedEdited) {
          return videoJson(
            {
              success: false,
              migrationRequired: true,
              migrationFile: VIDEO_PLATFORM_MIGRATION_FILE,
              error: `Apply ${VIDEO_PLATFORM_MIGRATION_FILE} to edit video tags, Shorts flag, and Video SEO fields.`,
            },
            503,
            adminCtx.noStoreHeaders
          );
        }
      }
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

function escapeXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const STATIC_SITE_URLS: Array<{ loc: string; changefreq: string; priority: string }> = [
  { loc: 'https://chatlustora.com/', changefreq: 'daily', priority: '1.0' },
  { loc: 'https://chatlustora.com/rooms', changefreq: 'daily', priority: '0.9' },
  { loc: 'https://chatlustora.com/dating', changefreq: 'weekly', priority: '0.9' },
  { loc: 'https://chatlustora.com/chat/bangla', changefreq: 'daily', priority: '0.9' },
  { loc: 'https://chatlustora.com/chat/indian', changefreq: 'weekly', priority: '0.8' },
  { loc: 'https://chatlustora.com/forum', changefreq: 'daily', priority: '0.8' },
  { loc: 'https://chatlustora.com/blog', changefreq: 'weekly', priority: '0.7' },
  { loc: 'https://chatlustora.com/videos', changefreq: 'hourly', priority: '0.9' },
  { loc: 'https://chatlustora.com/videos/shorts', changefreq: 'hourly', priority: '0.8' },
  { loc: 'https://chatlustora.com/safety', changefreq: 'monthly', priority: '0.7' },
  { loc: 'https://chatlustora.com/about', changefreq: 'monthly', priority: '0.6' },
  { loc: 'https://chatlustora.com/contact', changefreq: 'monthly', priority: '0.6' },
  { loc: 'https://chatlustora.com/help', changefreq: 'weekly', priority: '0.6' },
  { loc: 'https://chatlustora.com/faq', changefreq: 'weekly', priority: '0.6' },
  { loc: 'https://chatlustora.com/privacy', changefreq: 'monthly', priority: '0.5' },
  { loc: 'https://chatlustora.com/terms', changefreq: 'monthly', priority: '0.5' },
  { loc: 'https://chatlustora.com/sitemap', changefreq: 'monthly', priority: '0.4' },
];

export async function handleDynamicSitemapRequest(
  pathname: string,
  ctx: {
    baseSupabaseUrl: string;
    supabaseServiceKey: string;
    onCacheHit?: () => void;
  },
  request?: Request,
  execCtx?: { waitUntil?: (promise: Promise<any>) => void }
): Promise<Response | null> {
  const clean = pathname.replace(/\/+$/, '');
  if (clean !== '/sitemap.xml' && clean !== '/sitemap-videos.xml') {
    return null;
  }

  const edgeCache = request && request.method === 'GET' ? getDefaultEdgeCache() : null;
  const cacheKeyReq = request ? new Request(request.url, { method: 'GET' }) : null;

  if (edgeCache && cacheKeyReq) {
    try {
      const cached = await edgeCache.match(cacheKeyReq);
      if (cached) {
        ctx.onCacheHit?.();
        return new Response(cached.body, cached);
      }
    } catch {
      // Non-fatal cache lookup error
    }
  }

  let publishedPublicVideos: Array<{ id: string; lastmod: string; title: string }> = [];
  let publicCategories: string[] = [];

  if (ctx.baseSupabaseUrl && ctx.supabaseServiceKey) {
    try {
      let vidRes = await supabaseServiceFetch(
        ctx,
        'videos?status=eq.published&visibility=eq.public&select=id,status,visibility,title,published_at,updated_at,created_at&order=published_at.desc.nullslast,created_at.desc&limit=500'
      );
      if (!vidRes.ok) {
        const txt = await vidRes.text().catch(() => '');
        if (isMissingRelationOrColumnError(vidRes.status, txt, 'visibility')) {
          vidRes = await supabaseServiceFetch(
            ctx,
            'videos?status=eq.published&select=id,status,title,published_at,updated_at,created_at&order=published_at.desc.nullslast,created_at.desc&limit=500'
          );
        }
      }
      if (vidRes.ok) {
        const rows: any = await vidRes.json().catch(() => []);
        if (Array.isArray(rows)) {
          publishedPublicVideos = rows
            .filter(
              (r) =>
                r &&
                UUID_REGEX.test(String(r.id || '')) &&
                r.status === 'published' &&
                (!r.visibility || r.visibility === 'public')
            )
            .map((r) => {
              const rawDate = r.updated_at || r.published_at || r.created_at;
              const iso = rawDate && !Number.isNaN(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : '';
              return {
                id: String(r.id),
                lastmod: iso,
                title: String(r.title || ''),
              };
            });
        }
      }

      if (clean === '/sitemap.xml') {
        const catRes = await supabaseServiceFetch(ctx, 'video_categories?select=slug&order=slug.asc');
        if (catRes.ok) {
          const cats: any = await catRes.json().catch(() => []);
          if (Array.isArray(cats)) {
            publicCategories = cats
              .map((c) => normalizeTaxonomySlug(c?.slug))
              .filter(Boolean);
          }
        }
      }
    } catch {
      // Degrade safely to empty dynamic video entries on transient DB error
    }
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];

  if (clean === '/sitemap.xml') {
    for (const item of STATIC_SITE_URLS) {
      lines.push('  <url>');
      lines.push(`    <loc>${escapeXml(item.loc)}</loc>`);
      lines.push(`    <changefreq>${escapeXml(item.changefreq)}</changefreq>`);
      lines.push(`    <priority>${escapeXml(item.priority)}</priority>`);
      lines.push('  </url>');
    }
    for (const slug of publicCategories) {
      lines.push('  <url>');
      lines.push(`    <loc>${escapeXml(`https://chatlustora.com/videos/category/${encodeURIComponent(slug)}`)}</loc>`);
      lines.push('    <changefreq>daily</changefreq>');
      lines.push('    <priority>0.7</priority>');
      lines.push('  </url>');
    }
  } else {
    lines.push('  <url>');
    lines.push('    <loc>https://chatlustora.com/videos</loc>');
    lines.push('    <changefreq>hourly</changefreq>');
    lines.push('    <priority>0.9</priority>');
    lines.push('  </url>');
  }

  for (const v of publishedPublicVideos) {
    lines.push('  <url>');
    lines.push(`    <loc>${escapeXml(`https://chatlustora.com/videos/watch/${encodeURIComponent(v.id)}`)}</loc>`);
    if (v.lastmod) {
      lines.push(`    <lastmod>${escapeXml(v.lastmod)}</lastmod>`);
    }
    lines.push('    <changefreq>weekly</changefreq>');
    lines.push('    <priority>0.8</priority>');
    lines.push('  </url>');
  }

  lines.push('</urlset>');

  const sitemapResponse = new Response(lines.join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });

  if (edgeCache && cacheKeyReq) {
    try {
      const putPromise = edgeCache.put(cacheKeyReq, sitemapResponse.clone());
      if (execCtx?.waitUntil) {
        execCtx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    } catch {
      // Non-fatal
    }
  }

  return sitemapResponse;
}
