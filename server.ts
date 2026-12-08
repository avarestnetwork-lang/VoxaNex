import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import {
  createGuestSession,
  validateGuestToken,
  updateGuestAgeDeclaration,
  updateGuestAvatar,
  revokeGuestSession,
  cleanupExpiredSessions,
} from './src/server/guestSessionManager';
import { adminAuthMiddleware, parseCookies } from './src/server/adminAuthMiddleware';
import { isValidCallerTuneId, isValidRingtoneId } from './src/lib/callAudio';
import { handleWorkerAdminGovernanceRoute, recordAdminAuditLog } from './src/lib/adminGovernance';
import {
  handleAdminVideoPlatformRoute,
  handleDynamicSitemapRequest,
  handlePublicVideoPlatformRoute,
} from './src/lib/videoPlatformApi';
import {
  registerRoomStream,
  registerConversationStream,
  getRoomMessages,
  postRoomMessage,
  updateRoomPresence,
  removeRoomPresence,
  getRoomPresence,
  updateMemberAcrossRoomPresence,
  setRoomTyping,
  registerConversationMembers,
  getConversationMessages,
  postConversationMessage,
  isConversationMember,
  registerUserDMStream,
  getUserConversations,
  setUserBlock,
  fetchSafeLinkPreview,
  searchGifs,
  broadcastToUser,
} from './src/server/realtimeHub';
import {
  joinMatchmakingQueue,
  cancelMatchmakingQueue,
  pollTicketStatus,
  disconnectMatch,
  getActiveMatchForUser,
  registerTicketStream,
  registerMatchStream,
} from './src/server/matchmakingEngine';
import {
  getIceServers,
  initiateCall,
  acceptCall,
  rejectCall,
  endCall,
  postSignal,
  getCallSession,
  getActiveCallForUser,
  getCallSignals,
  getMissedCallsForUser,
  registerUserSignalingStream,
} from './src/server/webrtcCallHub';
import {
  getForumTopics,
  getForumTopicById,
  createForumTopic,
  editForumTopic,
  toggleLockForumTopic,
  togglePinForumTopic,
  replyToForumTopic,
  deleteForumTopic,
  deleteForumReply,
  moderateForumReply,
  getBlogArticles,
  getBlogArticleBySlug,
  saveBlogArticle,
  deleteBlogArticle,
  addBlogComment,
  moderateBlogComment,
  deleteBlogComment,
  getCommunityGuides,
  getCommunityGuideBySlug,
  updateCommunityGuide,
  COMMUNITY_GUIDES,
  EXTENDED_ROOMS_CATALOG,
  getDynamicRoomsCatalog,
  createDynamicRoom,
  updateDynamicRoom,
  deleteDynamicRoom,
  submitSafetyReport,
  getPlatformReports,
  getPublicReportStatus,
  updateReportStatus,
  imposeUserRestriction,
  checkUserRestriction,
  liftUserRestriction,
  getUserRestrictions,
  submitAppeal,
  getModerationAppeals,
  reviewAppeal,
  getModerationAuditLogs,
  getAgeAssuranceConfig,
  updateAgeAssuranceConfig,
  getUserAgeAssurance,
  submitAgeDeclaration,
  initiateAgeProviderSession,
  completeAgeProviderVerification,
  revokeAgeVerification,
  isUserEligibleForAdultAreas,
  getBlockedUsers,
  addBlockedUserEntry,
  removeBlockedUserEntry,
  exportUserData,
  purgeUserData,
  updatePlatformSettings,
  getPlatformSettings,
  getRoomModerators,
  assignRoomModerator,
  revokeRoomModerator,
} from './src/server/communityAdminHub';
import {
  validateYouTubeUrl,
  validateMediaUpload,
  removeMediaUpload,
  flagMediaUpload,
  getMediaList,
  EXTERNAL_PROVIDERS_DOCUMENTATION,
} from './src/server/mediaAndEmbedManager';
import { validateMediaBinary } from './src/lib/mediaValidation';
import {
  listDurableConnections,
  createDurableConnectionRequest,
  respondDurableConnectionRequest,
  deleteDurableConnection,
  getSanitizedProfilePreview,
} from './src/utils/connectionsPersistence';
import {
  detectApproxCountryFromRequestHeaders,
  normalizeCountryCode,
} from './src/utils/profilePrivacy';

dotenv.config();

// In-memory avatar storage for Node/Express local dev & test parity with R2
const devAvatarStore = new Map<string, { bytes: Buffer; contentType: string; updatedAt: string }>();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Robustly authenticate a request, supporting both registered members (Supabase JWT)
 * and guests (ChatLustora cryptographic tokens).
 */
async function computeTokenHash(token: string): Promise<string> {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function authenticateRequest(
  req: express.Request,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string; supabaseAnonKey?: string },
  bodyToken?: string
): Promise<{ verifiedUserId: string; isGuestCaller: boolean; guestSession?: any; memberGender?: string; memberCountry?: string; memberShowCountry?: boolean } | { errorCode: number; error: string }> {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  const headerGuestToken = bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null;
  const memberJwt = bearerToken && !bearerToken.startsWith('vx_gst_') ? bearerToken : null;
  const effectiveBodyToken = bodyToken && bodyToken.startsWith('vx_gst_') ? bodyToken : null;

  // 1. Registered member priority
  if (memberJwt) {
    if (!dbEnv.supabaseUrl) {
      return { errorCode: 503, error: 'Server configuration error: Database bindings missing.' };
    }

    let verifiedUserId: string | null = null;
    let memberGender: string | undefined;
    let memberCountry: string | undefined;
    let memberShowCountry = true;
    try {
      const userRes = await fetch(`${dbEnv.supabaseUrl}/auth/v1/user`, {
        headers: {
          'apikey': dbEnv.supabaseAnonKey || dbEnv.supabaseServiceKey || '',
          'Authorization': `Bearer ${memberJwt}`,
        },
      });
      if (userRes.ok) {
        const userData: any = await userRes.json();
        if (userData && userData.id) {
          verifiedUserId = userData.id;
          const rawGender = typeof userData?.user_metadata?.gender === 'string' ? userData.user_metadata.gender.trim().toLowerCase() : '';
          if (['male', 'female', 'couple', 'other', 'non_binary', 'prefer_not_to_say'].includes(rawGender)) {
            memberGender = rawGender;
          }
          memberCountry = normalizeCountryCode(userData?.user_metadata?.country);
          memberShowCountry =
            userData?.user_metadata?.showCountry !== false &&
            userData?.user_metadata?.show_country !== false;
        }
      }
    } catch {
      // Intentionally swallow network errors and let verifiedUserId remain null
    }

    if (verifiedUserId) {
      return { verifiedUserId, isGuestCaller: false, memberGender, memberCountry, memberShowCountry };
    }
    
    // Explicit rejection if JWT provided but invalid (prevent silent downgrade)
    return { errorCode: 401, error: 'Unauthorized: Invalid or expired member authentication token.' };
  }

  // 2. Guest token handling
  const finalGuestToken = headerGuestToken || effectiveBodyToken;
  if (finalGuestToken) {
    if (headerGuestToken && effectiveBodyToken && headerGuestToken !== effectiveBodyToken) {
      return { errorCode: 400, error: 'Conflicting guest authentication tokens in header and body.' };
    }

    let authCheck: ReturnType<typeof validateGuestToken>;
    try {
      authCheck = validateGuestToken(finalGuestToken);
    } catch {
      return { errorCode: 503, error: 'Server configuration error: Guest session authentication unavailable.' };
    }
    if (!authCheck.valid || !authCheck.session) {
      return { errorCode: 401, error: `Unauthorized: ${authCheck.reason || 'Invalid or expired guest session token.'}` };
    }

    const isProdOrCi = process.env.NODE_ENV === 'production' || 
                       Boolean(process.env.CI) || 
                       process.env.ENVIRONMENT === 'production' || 
                       process.env.ENVIRONMENT === 'staging';

    if (isProdOrCi && (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey)) {
      return { errorCode: 503, error: 'Server configuration error: Database bindings unavailable in production environment.' };
    }

    // MANDATORY: Durable database verification if bindings are available (Production Hardening)
    if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
      try {
        const tokenHash = await computeTokenHash(finalGuestToken);
        const baseGuestUrl = `${dbEnv.supabaseUrl}/rest/v1/guest_sessions?session_token_hash=eq.${encodeURIComponent(tokenHash)}`;
        let res = await fetch(`${baseGuestUrl}&select=id,is_revoked,expires_at,avatar,nickname`, {
          headers: {
            'apikey': dbEnv.supabaseServiceKey,
            'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
          },
        });
        if (!res.ok) {
          res = await fetch(`${baseGuestUrl}&select=id,is_revoked,expires_at`, {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          });
        }
        if (!res.ok) {
          return { errorCode: 401, error: 'Unauthorized: Durable session verification failed.' };
        }

        const rows: any = await res.json();
        if (!Array.isArray(rows) || rows.length === 0) {
          return { errorCode: 401, error: 'Unauthorized: Guest session not recognized by durable store.' };
        }
        if (rows.length > 1) {
          return { errorCode: 401, error: 'Unauthorized: Duplicate guest session records detected.' };
        }

        const row = rows[0];
        if (row.is_revoked !== false) {
          return { errorCode: 401, error: 'Unauthorized: Guest session has been revoked by security policy.' };
        }
        if (!row.expires_at || isNaN(Date.parse(row.expires_at)) || !Number.isFinite(Date.parse(row.expires_at))) {
          return { errorCode: 401, error: 'Unauthorized: Invalid guest session expiration in database.' };
        }
        if (Date.now() >= Date.parse(row.expires_at)) {
          return { errorCode: 401, error: 'Unauthorized: Guest session has expired in database.' };
        }
        if (row.avatar) {
          authCheck.session.avatar = row.avatar;
        }
        if (row.nickname) {
          authCheck.session.nickname = row.nickname;
        }
      } catch {
        return { errorCode: 401, error: 'Unauthorized: Durable session verification network error.' };
      }
    }

    return { verifiedUserId: authCheck.session.id, isGuestCaller: true, guestSession: authCheck.session };
  }

  return { errorCode: 401, error: 'Unauthorized: Authentication required.' };
}

/**
 * Fetch member profile from Supabase for identity derivation.
 */
async function fetchMemberProfile(
  userId: string,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<{ nickname: string; avatar: string }> {
  const fallback = { nickname: 'User', avatar: '👤' };
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) return fallback;
  try {
    const res = await fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=nickname,avatar_url`, {
      headers: {
        'apikey': dbEnv.supabaseServiceKey,
        'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
      },
    });
    if (res.ok) {
      const rows: any = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return {
          nickname: rows[0].nickname || fallback.nickname,
          avatar: rows[0].avatar_url || fallback.avatar,
        };
      }
    }
  } catch (err) {
    console.error('[Server] Error fetching member profile:', err);
  }
  return fallback;
}

const EXPRESS_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExpressPlaceholderAvatar(avatar?: string | null): boolean {
  const trimmed = (avatar || '').trim();
  return !trimmed || trimmed === '👤' || trimmed === '⚡' || trimmed === '🤖' || trimmed === '👻';
}

async function enrichMessagesWithLiveAvatarsInExpress<
  T extends { senderId?: string; senderAvatar?: string; senderNickname?: string; isSystem?: boolean }
>(
  messages: T[],
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string },
  roomId?: string
): Promise<T[]> {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const liveMap = new Map<string, { avatar?: string; nickname?: string }>();
  if (roomId) {
    for (const member of getRoomPresence(roomId)) {
      if (member?.id) {
        liveMap.set(member.id, { avatar: member.avatar, nickname: member.nickname });
      }
    }
  }

  const userIds = new Set<string>();
  const guestIds = new Set<string>();
  for (const m of messages) {
    if (!m.senderId || m.isSystem) continue;
    if (EXPRESS_UUID_REGEX.test(m.senderId)) {
      userIds.add(m.senderId);
    } else if (m.senderId.startsWith('guest_')) {
      guestIds.add(m.senderId);
    }
  }

  if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
    const headers = {
      apikey: dbEnv.supabaseServiceKey,
      Authorization: `Bearer ${dbEnv.supabaseServiceKey}`,
    };
    const fetches: Promise<void>[] = [];
    if (userIds.size > 0) {
      const encoded = Array.from(userIds).slice(0, 100).map((id) => encodeURIComponent(id)).join(',');
      fetches.push(
        fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=in.(${encoded})&select=id,nickname,avatar_url`, { headers })
          .then(async (res) => {
            if (!res.ok) return;
            const rows: any = await res.json().catch(() => []);
            if (Array.isArray(rows)) {
              for (const r of rows) {
                if (r?.id) {
                  liveMap.set(r.id, { avatar: r.avatar_url || undefined, nickname: r.nickname || undefined });
                }
              }
            }
          })
          .catch(() => {})
      );
    }
    if (guestIds.size > 0) {
      const encoded = Array.from(guestIds).slice(0, 100).map((id) => encodeURIComponent(id)).join(',');
      fetches.push(
        fetch(`${dbEnv.supabaseUrl}/rest/v1/guest_sessions?id=in.(${encoded})&select=id,nickname,avatar`, { headers })
          .then(async (res) => {
            if (!res.ok) return;
            const rows: any = await res.json().catch(() => []);
            if (Array.isArray(rows)) {
              for (const r of rows) {
                if (r?.id) {
                  liveMap.set(r.id, { avatar: r.avatar || undefined, nickname: r.nickname || undefined });
                }
              }
            }
          })
          .catch(() => {})
      );
    }
    if (fetches.length > 0) {
      await Promise.all(fetches);
    }
  }

  return messages.map((msg) => {
    if (msg.isSystem || !msg.senderId) return msg;
    const live = liveMap.get(msg.senderId);
    const hasDevUpload = devAvatarStore.has(msg.senderId);
    const liveAvatar = live?.avatar;
    const resolvedAvatar = !isExpressPlaceholderAvatar(liveAvatar)
      ? liveAvatar!
      : hasDevUpload
      ? `/api/profile/avatar/${msg.senderId}`
      : (msg.senderAvatar || liveAvatar || '👤');
    return {
      ...msg,
      senderNickname: live?.nickname || msg.senderNickname,
      senderAvatar: resolvedAvatar,
    };
  });
}

export function createExpressApp(dbEnvOverride?: {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  supabaseAnonKey?: string;
}) {
  const app = express();

  // Supabase Env Context
  const baseSupabaseUrl = dbEnvOverride?.supabaseUrl ?? (process.env.VITE_SUPABASE_URL || '');
  const supabaseAnonKey = dbEnvOverride?.supabaseAnonKey ?? (process.env.VITE_SUPABASE_ANON_KEY || '');
  const supabaseServiceKey = dbEnvOverride?.supabaseServiceKey ?? (process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  const dbEnv = { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey };

  app.use(express.json());

  // Cross-Origin Resource Sharing (CORS) for Cloudflare Workers & external web clients
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  // ---------------------------------------------------------------------------
  // SECURE BACKEND API ROUTES
  // ---------------------------------------------------------------------------

  // System Health & Diagnostics
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'healthy',
      app: 'ChatLustora',
      phase: 'Phase 3 Real-Time Public & Private Chat',
      timestamp: new Date().toISOString(),
      supabaseConfigured: Boolean(
        process.env.VITE_SUPABASE_URL &&
        !process.env.VITE_SUPABASE_URL.includes('your-project-ref')
      ),
    });
  });

  // Approximate ISO-3166 alpha-2 country lookup from edge headers (never exposes IP/coordinates)
  app.get('/api/geo/country', (req, res) => {
    const detected = detectApproxCountryFromRequestHeaders(undefined, req.headers);
    res.json({
      success: true,
      countryCode: detected?.countryCode || null,
      countryName: detected?.countryName || null,
      flag: detected?.flag || null,
    });
  });

  // ---------------------------------------------------------------------------
  // GUEST SESSION ENDPOINTS
  // ---------------------------------------------------------------------------
  app.post('/api/guest/session', async (req, res) => {
    const { nickname, avatar, languagePref, is18Verified, gender, ageDeclarationAccepted, country: bodyCountry } = req.body || {};

    if (!nickname || typeof nickname !== 'string' || nickname.trim().length < 2) {
      return res.status(400).json({
        success: false,
        error: 'Invalid nickname: Must be at least 2 characters.',
      });
    }

    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';

    const resolvedCountry =
      normalizeCountryCode(bodyCountry) ||
      detectApproxCountryFromRequestHeaders(undefined, req.headers)?.countryCode;

    const result = createGuestSession({
      nickname: nickname.trim(),
      avatar: avatar || '⚡',
      languagePref: languagePref === 'bn' ? 'bn' : 'en',
      // Guests never hold trusted third-party 18+ verification on session creation
      is18Verified: false,
      ageDeclarationAccepted: Boolean(ageDeclarationAccepted ?? is18Verified),
      ipAddress,
      gender: gender || 'prefer_not_to_say',
      country: resolvedCountry,
    });

    if (!result.success || !result.session) {
      return res.status(429).json({ success: false, error: result.error });
    }

    const tokenHash = await computeTokenHash(result.session.token);
    const guestSessionRecord = {
      id: result.session.id,
      session_token_hash: tokenHash,
      nickname: result.session.nickname,
      avatar: result.session.avatar,
      language_pref: result.session.languagePref,
      is_18_verified: false,
      verified_at: null,
      expires_at: new Date(result.session.expiresAt).toISOString(),
      is_revoked: false,
    };

    if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
      try {
        const dbRes = await fetch(`${dbEnv.supabaseUrl}/rest/v1/guest_sessions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'apikey': dbEnv.supabaseServiceKey,
            'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            'Prefer': 'return=representation',
          },
          body: JSON.stringify(guestSessionRecord),
        });
        if (!dbRes.ok) {
          const errText = await dbRes.text().catch(() => '');
          console.error(`[Server] Supabase guest session insert failed HTTP ${dbRes.status}:`, errText);
          return res.status(500).json({
            success: false,
            error: `Database session registration failed (HTTP ${dbRes.status}).`,
          });
        }
      } catch (err) {
        console.error('[Server] Supabase guest session insert error:', err);
        return res.status(500).json({
          success: false,
          error: 'Database connection error during guest registration.',
        });
      }
    }

    res.json({
      success: true,
      session: {
        id: result.session.id,
        token: result.session.token,
        nickname: result.session.nickname,
        avatar: result.session.avatar,
        gender: result.session.gender,
        ...(result.session.country ? { country: result.session.country } : {}),
        languagePref: result.session.languagePref,
        is18Verified: result.session.is18Verified,
        ageDeclarationAccepted: result.session.ageDeclarationAccepted,
        expiresAt: result.session.expiresAt,
      },
      disclaimer:
        'Guest credentials grant server-validated access to public rooms only. Guest sessions are temporary and do not provide absolute cryptographic anonymity against unlawful conduct.',
    });
  });

  app.post('/api/guest/session/age-declaration', async (req, res) => {
    const { token: bodyToken, guestToken, accepted, ageDeclarationAccepted } = req.body || {};
    const authHeader = req.headers['authorization'];
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;
    const rawToken =
      (typeof bodyToken === 'string' && bodyToken.trim()) ||
      (typeof guestToken === 'string' && guestToken.trim()) ||
      (bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null);

    if (!rawToken) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Valid guest session token is required.' });
    }

    const rawAccepted = accepted ?? ageDeclarationAccepted;
    if (typeof rawAccepted !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Bad Request: Boolean age declaration status is required.' });
    }

    const rotated = updateGuestAgeDeclaration(rawToken, rawAccepted);
    if (!rotated.success || !rotated.session || !rotated.oldTokenHash) {
      return res.status(401).json({ success: false, error: rotated.reason || 'Invalid or expired guest session' });
    }

    if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
      try {
        const dbRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(rotated.session.id)}&session_token_hash=eq.${encodeURIComponent(rotated.oldTokenHash)}&is_revoked=eq.false`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify({
              session_token_hash: rotated.session.tokenHash,
              last_active_at: new Date().toISOString(),
            }),
          }
        );
        if (!dbRes.ok) {
          return res.status(500).json({ success: false, error: `Database update failed (HTTP ${dbRes.status}).` });
        }
        const rows: any = await dbRes.json().catch(() => null);
        if (!Array.isArray(rows) || rows.length !== 1) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Guest session is no longer active.' });
        }
      } catch {
        return res.status(500).json({ success: false, error: 'Database connection error updating age declaration.' });
      }
    }

    return res.json({
      success: true,
      session: {
        id: rotated.session.id,
        token: rotated.session.token,
        nickname: rotated.session.nickname,
        avatar: rotated.session.avatar,
        gender: rotated.session.gender,
        ...(rotated.session.country ? { country: rotated.session.country } : {}),
        languagePref: rotated.session.languagePref,
        is18Verified: rotated.session.is18Verified,
        ageDeclarationAccepted: rotated.session.ageDeclarationAccepted,
        expiresAt: rotated.session.expiresAt,
      },
    });
  });

  app.post('/api/guest/validate', async (req, res) => {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json({ valid: false, reason: 'Token required' });
    }
    const result = validateGuestToken(token);
    if (!result.valid || !result.session) {
      return res.json(result);
    }

    if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
      try {
        const tokenHash = await computeTokenHash(token);
        const baseGuestUrl = `${dbEnv.supabaseUrl}/rest/v1/guest_sessions?session_token_hash=eq.${encodeURIComponent(tokenHash)}`;
        let dbRes = await fetch(`${baseGuestUrl}&select=id,is_revoked,expires_at,avatar,nickname`, {
          headers: {
            'apikey': dbEnv.supabaseServiceKey,
            'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
          },
        });
        if (!dbRes.ok) {
          dbRes = await fetch(`${baseGuestUrl}&select=id,is_revoked,expires_at`, {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          });
        }
        if (dbRes.ok) {
          const rows: any = await dbRes.json();
          if (Array.isArray(rows) && rows.length > 0) {
            const row = rows[0];
            if (row.is_revoked) {
              return res.json({ valid: false, reason: 'Guest session has been revoked by security policy' });
            }
            if (row.expires_at && Date.now() >= Date.parse(row.expires_at)) {
              return res.json({ valid: false, reason: 'Guest session has expired in database' });
            }
            if (row.avatar) {
              result.session.avatar = row.avatar;
            }
            if (row.nickname) {
              result.session.nickname = row.nickname;
            }
          } else {
            return res.json({ valid: false, reason: 'Guest session not recognized by durable store' });
          }
        }
      } catch {
        // Safe fallback if network error
      }
    }

    res.json(result);
  });

  app.post('/api/guest/revoke', async (req, res) => {
    const { token, sessionId } = req.body || {};
    const target = token || sessionId;
    if (!target) {
      return res.status(400).json({ success: false, error: 'Token or sessionId required' });
    }
    const revoked = revokeGuestSession(target);

    if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
      try {
        let filter = '';
        if (target.startsWith('vx_gst_')) {
          const tokenHash = await computeTokenHash(target);
          filter = `session_token_hash=eq.${encodeURIComponent(tokenHash)}`;
        } else {
          filter = `id=eq.${encodeURIComponent(target)}`;
        }

        const dbRes = await fetch(`${dbEnv.supabaseUrl}/rest/v1/guest_sessions?${filter}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'apikey': dbEnv.supabaseServiceKey,
            'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            'Prefer': 'return=representation',
          },
          body: JSON.stringify({
            is_revoked: true,
            revoked_at: new Date().toISOString(),
          }),
        });
        if (!dbRes.ok) {
          const errText = await dbRes.text().catch(() => '');
          console.error(`[Server] Supabase guest session revoke failed HTTP ${dbRes.status}:`, errText);
        }
      } catch (err) {
        console.error('[Server] Supabase guest session revoke error:', err);
      }
    }

    res.json({ success: revoked });
  });

  // ---------------------------------------------------------------------------
  // PUBLIC ROOM REAL-TIME ENDPOINTS
  // ---------------------------------------------------------------------------

  // SSE Real-time event stream for a room
  app.get('/api/chat/rooms/:roomId/events', (req, res) => {
    const { roomId } = req.params;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerRoomStream(roomId, res);
  });

  // Get message history with pagination
  app.get('/api/chat/rooms/:roomId/messages', async (req, res) => {
    const { roomId } = req.params;
    const limit = Math.min(parseInt((req.query.limit as string) || '50', 10), 100);
    const before = req.query.before as string | undefined;

    const rawMessages = getRoomMessages(roomId, limit, before);
    const messages = await enrichMessagesWithLiveAvatarsInExpress(rawMessages, dbEnv, roomId);
    res.json({ success: true, messages });
  });

  // Post message to room (Authenticated User or Validated Guest)
  app.post('/api/chat/rooms/:roomId/messages', async (req, res) => {
    const { roomId } = req.params;
    const {
      senderId: clientSenderId,
      senderNickname: _clientSenderNickname,
      senderAvatar: _clientSenderAvatar,
      senderType: bodySenderType,
      guestToken,
      content,
      mediaUrl,
      mediaType,
      linkPreview,
      clientNonce,
    } = req.body || {};

    // 1. Normalize effective sender type before authorization
    const senderType = bodySenderType || 'guest';
    if (!['registered', 'guest'].includes(senderType)) {
      return res.status(400).json({ success: false, error: 'Invalid senderType.' });
    }

    // 2. Authenticate Request
    const authResult = await authenticateRequest(req, dbEnv, guestToken);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const { verifiedUserId, isGuestCaller, guestSession } = authResult;

    // Cross-check declared type and verified identity
    if (isGuestCaller && senderType !== 'guest') {
      return res.status(403).json({ success: false, error: 'Forbidden: Guest session cannot claim registered identity.' });
    }
    if (!isGuestCaller && senderType !== 'registered') {
      return res.status(403).json({ success: false, error: 'Forbidden: Registered session cannot be downgraded to guest identity.' });
    }

    // 3. Identity Spoofing Check
    if (clientSenderId && clientSenderId !== verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Sender identity mismatch (spoofing attempt rejected).' });
    }

    // 4. Derive Identity from Verified Source
    let verifiedNickname: string;
    let verifiedAvatar: string;

    if (isGuestCaller) {
      if (!guestSession || !guestSession.id) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Invalid guest session.' });
      }
      verifiedNickname = guestSession.nickname;
      verifiedAvatar = guestSession.avatar;
    } else {
      const profile = await fetchMemberProfile(verifiedUserId, dbEnv);
      verifiedNickname = profile.nickname;
      verifiedAvatar = profile.avatar;
    }

    const postResult = postRoomMessage({
      roomId,
      senderId: verifiedUserId,
      senderNickname: verifiedNickname,
      senderAvatar: verifiedAvatar,
      senderType: isGuestCaller ? 'guest' : 'registered',
      rawContent: content,
      mediaUrl,
      mediaType,
      linkPreview,
      clientNonce,
    });

    if (!postResult.success) {
      return res.status(400).json({ success: false, error: postResult.error });
    }

    res.json({ success: true, message: postResult.message });
  });

  // Post presence / heartbeat
  app.post('/api/chat/rooms/:roomId/presence', async (req, res) => {
    const { roomId } = req.params;
    const { id, action, status, guestToken } = req.body || {};

    // 1. Authenticate to prevent impersonation
    const authResult = await authenticateRequest(req, dbEnv, guestToken);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    if (id && id !== authResult.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Identity mismatch in presence update.' });
    }

    if (action === 'leave' || status === 'offline') {
      removeRoomPresence(roomId, authResult.verifiedUserId);
      return res.json({ success: true, members: getRoomPresence(roomId) });
    }

    let verifiedNickname: string;
    let verifiedAvatar: string;
    let verifiedGender: string | undefined;
    let verifiedCountry: string | undefined;
    let verifiedShowCountry = true;

    if (authResult.isGuestCaller && authResult.guestSession) {
      verifiedNickname = authResult.guestSession.nickname || 'Guest';
      verifiedAvatar = authResult.guestSession.avatar || '⚡';
      verifiedGender = authResult.guestSession.gender;
      verifiedCountry = normalizeCountryCode(authResult.guestSession.country);
    } else {
      const profile = await fetchMemberProfile(authResult.verifiedUserId, dbEnv);
      verifiedNickname = profile.nickname;
      verifiedAvatar = profile.avatar;
      verifiedGender = authResult.memberGender;
      verifiedShowCountry = authResult.memberShowCountry !== false;
      verifiedCountry = verifiedShowCountry
        ? normalizeCountryCode(authResult.memberCountry)
        : undefined;
    }

    updateRoomPresence(roomId, {
      id: authResult.verifiedUserId,
      nickname: verifiedNickname,
      avatar: verifiedAvatar,
      isGuest: authResult.isGuestCaller,
      gender: verifiedGender,
      ...(verifiedCountry ? { country: verifiedCountry } : {}),
      ...(verifiedShowCountry === false ? { showCountry: false } : {}),
      lastSeen: Date.now(),
    });

    res.json({ success: true, members: getRoomPresence(roomId) });
  });

  // Get active online room members
  app.get('/api/chat/rooms/:roomId/presence', (req, res) => {
    const { roomId } = req.params;
    res.json({ success: true, members: getRoomPresence(roomId) });
  });

  // Typing indicator
  app.post('/api/chat/rooms/:roomId/typing', async (req, res) => {
    const { roomId } = req.params;
    const { memberId, isTyping, guestToken } = req.body || {};

    const authResult = await authenticateRequest(req, dbEnv, guestToken);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    if (memberId && memberId !== authResult.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Identity mismatch in typing update.' });
    }

    let verifiedNickname: string;
    if (authResult.isGuestCaller && authResult.guestSession) {
      verifiedNickname = authResult.guestSession.nickname || 'Guest';
    } else {
      const profile = await fetchMemberProfile(authResult.verifiedUserId, dbEnv);
      verifiedNickname = profile.nickname;
    }

    setRoomTyping(roomId, authResult.verifiedUserId, verifiedNickname, Boolean(isTyping));
    res.json({ success: true });
  });

  // ---------------------------------------------------------------------------
  // PRIVATE DIRECT MESSAGING ENDPOINTS
  // ---------------------------------------------------------------------------

  // Initialize or fetch direct conversation
  app.post('/api/chat/conversations', async (req, res) => {
    const { userId, partnerId } = req.body || {};
    if (!userId || !partnerId) {
      return res.status(400).json({ success: false, error: 'User ID and Partner ID are required.' });
    }

    // Auth verification
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    if (authResult.verifiedUserId !== userId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Identity mismatch.' });
    }

    // Deterministic conversation ID for two peers
    const sorted = [userId, partnerId].sort();
    const convId = `conv_${sorted[0]}_${sorted[1]}`;

    registerConversationMembers(convId, [userId, partnerId]);
    res.json({ success: true, conversationId: convId });
  });

  // User-level SSE Stream for incoming direct messages & notifications
  app.get('/api/chat/user/:userId/events', async (req, res) => {
    const { userId } = req.params;
    
    const authResult = await authenticateRequest(req, dbEnv, req.query.guestToken as string);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    if (authResult.verifiedUserId !== userId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Cannot subscribe to another user\'s DM stream.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerUserDMStream(userId, res);
  });

  // Get active conversations list for user
  app.get('/api/chat/conversations/list', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv, req.query.guestToken as string);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const convs = await getUserConversations(authResult.verifiedUserId);
    res.json({ success: true, conversations: convs });
  });

  // SSE Stream for direct 1-on-1 conversation
  app.get('/api/chat/conversations/:id/events', async (req, res) => {
    const { id } = req.params;
    
    const authResult = await authenticateRequest(req, dbEnv, req.query.guestToken as string);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const isMember = await isConversationMember(id, authResult.verifiedUserId);
    if (!isMember) {
      return res.status(403).json({ success: false, error: 'Forbidden: You are not a member of this conversation.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerConversationStream(id, res);
  });

  // Get conversation history
  app.get('/api/chat/conversations/:id/messages', async (req, res) => {
    const { id } = req.params;
    
    const authResult = await authenticateRequest(req, dbEnv, req.query.guestToken as string);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const rawMessages = await getConversationMessages(id, authResult.verifiedUserId);
    const messages = await enrichMessagesWithLiveAvatarsInExpress(rawMessages, dbEnv);
    res.json({ success: true, messages });
  });

  // Send direct message
  app.post('/api/chat/conversations/:id/messages', async (req, res) => {
    const { id } = req.params;
    const {
      guestToken,
      senderId: clientSenderId,
      senderNickname: clientSenderNickname,
      senderAvatar: clientSenderAvatar,
      content,
      mediaUrl,
      mediaType,
      linkPreview,
      clientNonce,
    } = req.body || {};

    // 1. Authenticate
    const authResult = await authenticateRequest(req, dbEnv, guestToken);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const { verifiedUserId, isGuestCaller, guestSession } = authResult;

    // 2. Identity Check
    if (clientSenderId && clientSenderId !== verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Sender identity mismatch.' });
    }

    // 3. Derive Identity
    let verifiedNickname: string;
    let verifiedAvatar: string;

    if (isGuestCaller && guestSession) {
      verifiedNickname = guestSession.nickname;
      verifiedAvatar = guestSession.avatar;
    } else {
      const profile = await fetchMemberProfile(verifiedUserId, dbEnv);
      verifiedNickname = profile.nickname;
      verifiedAvatar = profile.avatar;
    }

    const postResult = await postConversationMessage({
      conversationId: id,
      senderId: verifiedUserId,
      senderNickname: verifiedNickname,
      senderAvatar: verifiedAvatar,
      rawContent: content,
      mediaUrl,
      mediaType,
      linkPreview,
      clientNonce,
    });

    if (!postResult.success) {
      return res.status(400).json({ success: false, error: postResult.error });
    }

    res.json({ success: true, message: postResult.message });
  });

  // Block / Unblock peer
  app.post('/api/moderation/block', async (req, res) => {
    const { blockerId, targetId, targetNickname, targetAvatar, blocked, reason } = req.body || {};
    if (!blockerId || !targetId) {
      return res.status(400).json({ success: false, error: 'Both IDs are required.' });
    }
    
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
    if (blockerId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });

    const isBlocked = Boolean(blocked);
    setUserBlock(blockerId, targetId, isBlocked);

    if (isBlocked) {
      addBlockedUserEntry({
        blockerId,
        targetId,
        targetNickname: targetNickname || targetId,
        targetAvatar: targetAvatar || '👤',
        reason,
      });
    } else {
      removeBlockedUserEntry(blockerId, targetId);
    }

    res.json({ success: true, blocked: isBlocked });
  });

  // Get user's blocked list
  app.get('/api/moderation/blocks', async (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
    if (userId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });

    const blockedList = getBlockedUsers(userId);
    res.json({ success: true, blockedUsers: blockedList });
  });

  // Check active restriction status for a user
  app.get('/api/moderation/status', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const status = checkUserRestriction(userId);
    res.json({ success: true, ...status });
  });

  // ---------------------------------------------------------------------------
  // RANDOM MATCHMAKING ENGINE ROUTES (Phase 4)
  // ---------------------------------------------------------------------------

  // Join Queue or Attempt Immediate Match
  app.post('/api/matchmaking/join', async (req, res) => {
    const { userId, nickname, avatar, isGuest, languagePref, regionPool, interests } = req.body || {};

    if (!userId || !nickname) {
      return res.status(400).json({ success: false, error: 'User ID and nickname are required.' });
    }

    let verifiedAdultStatus = false;
    if (req.headers['authorization']) {
      const authRes = await authenticateRequest(req, dbEnv);
      if ('errorCode' in authRes) {
        return res.status(authRes.errorCode).json({ success: false, error: authRes.error });
      }
      if (authRes.verifiedUserId !== userId) {
        return res.status(403).json({ success: false, error: 'Identity mismatch.' });
      }
      if (authRes.isGuestCaller) {
        verifiedAdultStatus = Boolean(authRes.guestSession?.ageDeclarationAccepted || authRes.guestSession?.is18Verified);
      } else if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
        try {
          const profRes = await fetch(
            `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=is_18_verified`,
            {
              headers: {
                apikey: dbEnv.supabaseServiceKey,
                Authorization: `Bearer ${dbEnv.supabaseServiceKey}`,
              },
            }
          );
          if (profRes.ok) {
            const rows: any = await profRes.json().catch(() => []);
            verifiedAdultStatus = Boolean(Array.isArray(rows) && rows[0]?.is_18_verified === true);
          }
        } catch {
          verifiedAdultStatus = false;
        }
      }
    }

    const result = joinMatchmakingQueue({
      userId,
      nickname,
      avatar,
      isGuest: Boolean(isGuest),
      languagePref: languagePref || 'all',
      regionPool: regionPool || 'bangladesh',
      interests: Array.isArray(interests) ? interests : [],
      // Never trust unauthenticated client-submitted is18Verified flags
      is18Verified: verifiedAdultStatus,
    });

    if (!result.success) {
      return res.status(429).json({ success: false, error: result.error });
    }

    res.json(result);
  });

  // Cancel Queue Search
  app.post('/api/matchmaking/cancel', (req, res) => {
    const { ticketId, userId } = req.body || {};
    if (!ticketId || !userId) {
      return res.status(400).json({ success: false, error: 'ticketId and userId required.' });
    }

    const cancelled = cancelMatchmakingQueue(ticketId, userId);
    res.json({ success: cancelled });
  });

  // Poll Ticket Status / Heartbeat
  app.get('/api/matchmaking/status', (req, res) => {
    const ticketId = req.query.ticketId as string;
    const userId = req.query.userId as string;

    if (!ticketId || !userId) {
      return res.status(400).json({ success: false, error: 'ticketId and userId required.' });
    }

    const status = pollTicketStatus(ticketId, userId);
    res.json({ success: true, ...status });
  });

  // SSE Stream for Queue Ticket
  app.get('/api/matchmaking/queue/:ticketId/events', (req, res) => {
    const { ticketId } = req.params;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerTicketStream(ticketId, res);
  });

  // SSE Stream for Active Match Lifecycle
  app.get('/api/matchmaking/match/:matchId/events', (req, res) => {
    const { matchId } = req.params;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerMatchStream(matchId, res);
  });

  // Disconnect / Skip Active Match
  app.post('/api/matchmaking/disconnect', (req, res) => {
    const { matchId, userId } = req.body || {};
    if (!matchId || !userId) {
      return res.status(400).json({ success: false, error: 'matchId and userId required.' });
    }

    const result = disconnectMatch(matchId, userId);
    res.json(result);
  });

  // Query Current Active Match
  app.get('/api/matchmaking/active', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }

    const active = getActiveMatchForUser(userId);
    res.json({ success: true, active: active || null });
  });

  // ---------------------------------------------------------------------------
  // WEBRTC CALLING & SIGNALING ENDPOINTS (PHASE 5 - AUTHENTICATED)
  // ---------------------------------------------------------------------------

  const requireRegisteredCallAuth = async (req: express.Request, res: express.Response) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      res.status(authResult.errorCode).json({ success: false, error: authResult.error });
      return null;
    }
    if (authResult.isGuestCaller) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: Voice and video calling is restricted to registered members.',
      });
      return null;
    }
    return authResult;
  };

  // Fetch STUN & configured TURN servers (never exposes long-lived secrets to unauthenticated callers)
  app.get('/api/webrtc/ice-servers', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const iceServers = getIceServers();
    res.json({ success: true, iceServers });
  });

  // User Signaling Stream (SSE for incoming calls, answers, ICE candidates)
  app.get('/api/webrtc/signaling/:userId/events', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { userId } = req.params;
    if (auth.verifiedUserId !== userId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Cannot subscribe to another user\'s call signaling stream.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    registerUserSignalingStream(userId, res);
  });

  // Initiate call
  app.post('/api/webrtc/call/initiate', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;

    const {
      initiatorId: bodyInitiatorId,
      initiatorNickname,
      initiatorAvatar,
      calleeId,
      calleeNickname,
      calleeAvatar,
      mediaKind,
      conversationId,
    } = req.body || {};

    if (bodyInitiatorId && bodyInitiatorId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Initiator identity mismatch.' });
    }
    if (!calleeId || typeof calleeId !== 'string') {
      return res.status(400).json({ success: false, error: 'calleeId required.' });
    }
    if (calleeId.startsWith('guest_')) {
      return res.status(403).json({ success: false, error: 'Cannot initiate WebRTC calls with guest accounts.' });
    }

    const profile = await fetchMemberProfile(auth.verifiedUserId, dbEnv);
    const calleeProfile = await fetchMemberProfile(calleeId, dbEnv);

    const result = initiateCall({
      initiatorId: auth.verifiedUserId,
      initiatorNickname: profile.nickname || initiatorNickname || 'User',
      initiatorAvatar: profile.avatar || initiatorAvatar || '👤',
      calleeId,
      calleeNickname: calleeProfile.nickname !== 'User' ? calleeProfile.nickname : (calleeNickname || 'Partner'),
      calleeAvatar: calleeProfile.avatar !== '👤' ? calleeProfile.avatar : (calleeAvatar || '👤'),
      mediaKind: mediaKind === 'audio' ? 'audio' : 'video',
      conversationId,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Accept call
  app.post('/api/webrtc/call/accept', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId, calleeId } = req.body || {};
    if (calleeId && calleeId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Callee identity mismatch.' });
    }
    if (!callId) {
      return res.status(400).json({ success: false, error: 'callId required.' });
    }

    const result = acceptCall(callId, auth.verifiedUserId);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Reject call
  app.post('/api/webrtc/call/reject', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId, calleeId, reason } = req.body || {};
    if (calleeId && calleeId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Caller identity mismatch.' });
    }
    if (!callId) {
      return res.status(400).json({ success: false, error: 'callId required.' });
    }

    const result = rejectCall(callId, auth.verifiedUserId, reason);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // End call
  app.post('/api/webrtc/call/end', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId, userId, reason } = req.body || {};
    if (userId && userId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Caller identity mismatch.' });
    }
    if (!callId) {
      return res.status(400).json({ success: false, error: 'callId required.' });
    }

    const result = endCall(callId, auth.verifiedUserId, reason);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // WebRTC Signal Relay (Offer / Answer / ICE Candidates / Mute State)
  app.post('/api/webrtc/signal', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId, senderId, type, payload } = req.body || {};
    if (senderId && senderId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Sender identity mismatch.' });
    }
    if (!callId || !type || !payload) {
      return res.status(400).json({ success: false, error: 'callId, type, and payload required.' });
    }

    const result = postSignal({ callId, senderId: auth.verifiedUserId, type, payload });
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Query Active Call for User
  app.get('/api/webrtc/call/active', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const userId = (req.query.userId as string) || auth.verifiedUserId;
    if (userId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Cannot query another user\'s active call.' });
    }

    const call = getActiveCallForUser(auth.verifiedUserId);
    res.json({ success: true, call: call || null });
  });

  // Query Missed Calls for Callee (supports both registered members & verified guests, matching Worker)
  app.get(['/api/webrtc/calls/missed', '/api/webrtc/call/missed'], async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    const requestedUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
    const requestedCalleeId = typeof req.query.calleeId === 'string' ? req.query.calleeId.trim() : '';
    if (
      (requestedUserId && requestedUserId !== authResult.verifiedUserId) ||
      (requestedCalleeId && requestedCalleeId !== authResult.verifiedUserId)
    ) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Cannot query another user's missed calls.",
      });
    }

    const sinceParam = typeof req.query.since === 'string' ? req.query.since : undefined;
    let sinceMs: number | undefined = undefined;
    if (sinceParam) {
      const asNum = Number(sinceParam);
      if (Number.isFinite(asNum) && asNum > 0) {
        sinceMs = asNum;
      } else {
        const asDate = Date.parse(sinceParam);
        if (Number.isFinite(asDate) && asDate > 0) sinceMs = asDate;
      }
    }

    const calls = getMissedCallsForUser(authResult.verifiedUserId, sinceMs, 10);
    res.json({ success: true, calls });
  });

  // Query Call Signals (Polling fallback / reconnect recovery)
  app.get('/api/webrtc/call/:callId/signals', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId } = req.params;
    const after = req.query.after as string | undefined;
    const signals = getCallSignals(callId, auth.verifiedUserId, after);
    if (!signals) {
      return res.status(404).json({ success: false, error: 'Call not found or unauthorized.' });
    }
    res.json({ success: true, signals });
  });

  // Query Call Session Details
  app.get('/api/webrtc/call/:callId', async (req, res) => {
    const auth = await requireRegisteredCallAuth(req, res);
    if (!auth) return;
    const { callId } = req.params;
    const userId = (req.query.userId as string) || auth.verifiedUserId;
    if (userId !== auth.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Cannot query another user\'s call session.' });
    }

    const call = getCallSession(callId, auth.verifiedUserId);
    if (!call) {
      return res.status(404).json({ success: false, error: 'Call not found or unauthorized.' });
    }
    res.json({ success: true, call });
  });

  // ---------------------------------------------------------------------------
  // CONTENT UTILITIES: GIFS & LINK PREVIEW
  // ---------------------------------------------------------------------------
  app.get('/api/gifs/search', (req, res) => {
    const query = (req.query.q as string) || '';
    const results = searchGifs(query);
    res.json({ success: true, gifs: results });
  });

  app.post('/api/link-preview', async (req, res) => {
    const { url } = req.body || {};
    if (!url) {
      return res.status(400).json({ success: false, error: 'URL required' });
    }
    const preview = await fetchSafeLinkPreview(url);
    res.json({ success: true, preview });
  });

  // ---------------------------------------------------------------------------
  // PHASE 6: SAFETY, REPORTING, AGE ASSURANCE, CONNECTIONS & DATA PRIVACY
  // ---------------------------------------------------------------------------

  // Submit Actionable Safety Report
  app.post('/api/safety/report', (req, res) => {
    const {
      targetType,
      targetId,
      reportedTarget,
      reportedUserId,
      reporterId,
      reporterNickname,
      category,
      reasonText,
      evidenceSnapshot,
    } = req.body || {};

    const reporterIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';

    const result = submitSafetyReport({
      targetType,
      targetId,
      reportedTarget: reportedTarget || 'Target',
      reportedUserId,
      reporterId,
      reporterNickname,
      reporterIp,
      category,
      reasonText,
      evidenceSnapshot,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  // Check Status of User's Own Report (Privacy Protected)
  app.get('/api/safety/report/:id', (req, res) => {
    const reporterId = req.query.reporterId as string;
    const status = getPublicReportStatus(req.params.id, reporterId);
    if (!status) {
      return res.status(404).json({ success: false, error: 'Report not found.' });
    }
    res.json({ success: true, report: status });
  });

  // Age Assurance: Configuration & Statutory Notices
  app.get('/api/safety/age-assurance/config', (req, res) => {
    res.json({ success: true, config: getAgeAssuranceConfig() });
  });

  app.post('/api/admin/age-assurance/config', adminAuthMiddleware('admin'), (req, res) => {
    const actor = (req as any).adminUser?.username || 'Admin';
    const updated = updateAgeAssuranceConfig(req.body || {}, actor);
    res.json({ success: true, config: updated });
  });

  // Age Assurance: User Status & Eligibility Check
  app.get('/api/safety/age-assurance/status', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const record = getUserAgeAssurance(userId);
    const eligibility = isUserEligibleForAdultAreas(userId, userId.startsWith('guest_'));
    res.json({ success: true, record, eligibility });
  });

  // Age Assurance: Self-Declaration Submission
  app.post('/api/safety/age-assurance/declare', (req, res) => {
    const { userId, birthYear, consentAffirmed } = req.body || {};
    if (!userId || !birthYear) {
      return res.status(400).json({ success: false, error: 'userId and birthYear required.' });
    }
    const result = submitAgeDeclaration({
      userId,
      birthYear: parseInt(birthYear, 10),
      consentAffirmed: Boolean(consentAffirmed),
    });
    if (!result.success) {
      return res.status(403).json(result);
    }
    res.json(result);
  });

  // Age Assurance: Initiate Sandbox Provider Session (Persona / Yoti / Veriff)
  app.post('/api/safety/age-assurance/provider/session', (req, res) => {
    const { userId, provider } = req.body || {};
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const session = initiateAgeProviderSession({
      userId,
      provider: provider || 'veriff_sandbox',
    });
    if (!session.success) {
      return res.status(503).json(session);
    }
    res.json(session);
  });

  // Age Assurance: Complete Sandbox Provider Verification (Zero-Knowledge Hash)
  app.post('/api/safety/age-assurance/provider/complete', (req, res) => {
    const { userId, provider, sessionId, isAdultConfirmed, referenceProofToken } = req.body || {};
    if (!userId || !sessionId) {
      return res.status(400).json({ success: false, error: 'userId and sessionId required.' });
    }
    const result = completeAgeProviderVerification({
      userId,
      provider: provider || 'veriff_sandbox',
      sessionId,
      isAdultConfirmed: Boolean(isAdultConfirmed),
      referenceProofToken: referenceProofToken || 'tok_zk_proof_stub',
    });
    res.json(result);
  });

  // Age Assurance: Revoke Eligibility (Admin / Moderator)
  app.post('/api/admin/age-assurance/revoke', adminAuthMiddleware('moderator'), (req, res) => {
    const { userId, reason } = req.body || {};
    const actor = (req as any).adminUser?.username || 'Staff';
    const success = revokeAgeVerification(
      userId,
      reason || 'Eligibility revoked by moderation investigation.',
      actor
    );
    res.json({ success });
  });

  // User Connections / Friends Requests (Authenticated & Durable PostgreSQL)
  app.get('/api/connections', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Friend connections are restricted to registered members. Please login or register.',
      });
    }
    const requestedUserId = req.query.userId as string | undefined;
    if (requestedUserId && requestedUserId !== authResult.verifiedUserId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Cannot inspect connections belonging to another user.',
      });
    }
    const result = await listDurableConnections(authResult.verifiedUserId, dbEnv);
    return res.status(result.status).json(result.body);
  });

  app.post('/api/connections/request', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Guests cannot send friend requests. Please login or register to add friends.',
      });
    }
    const { requesterId, recipientId } = req.body || {};
    if (requesterId && requesterId !== authResult.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Requester identity mismatch.' });
    }
    const result = await createDurableConnectionRequest(authResult.verifiedUserId, recipientId, dbEnv);
    if (result.status === 200 && result.body?.success && result.body?.connection) {
      broadcastToUser(result.body.connection.recipientId, 'friend_request_received', {
        connection: result.body.connection,
      });
    }
    return res.status(result.status).json(result.body);
  });

  app.post('/api/connections/:id/respond', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Guests cannot respond to friend requests.',
      });
    }
    const { recipientId, accept, action } = req.body || {};
    if (recipientId && recipientId !== authResult.verifiedUserId) {
      return res.status(403).json({ success: false, error: 'Forbidden: Recipient identity mismatch.' });
    }
    const parsedAccept =
      typeof accept === 'boolean'
        ? accept
        : action === 'accept'
        ? true
        : action === 'reject' || action === 'decline'
        ? false
        : null;
    if (parsedAccept === null) {
      return res.status(400).json({ success: false, error: 'Bad Request: accept boolean is required.' });
    }
    const result = await respondDurableConnectionRequest(
      authResult.verifiedUserId,
      req.params.id,
      parsedAccept,
      dbEnv
    );
    if (result.status === 200 && result.body?.success && result.body?.connection) {
      const conn = result.body.connection;
      const payload = { connection: conn, status: conn.status };
      broadcastToUser(conn.requesterId, 'friend_request_updated', payload);
      broadcastToUser(conn.recipientId, 'friend_request_updated', payload);
    }
    return res.status(result.status).json(result.body);
  });

  app.delete('/api/connections/:id', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Guests cannot manage friend connections.',
      });
    }
    const result = await deleteDurableConnection(authResult.verifiedUserId, req.params.id, dbEnv);
    if (result.status === 200 && result.body?.success) {
      const nextStatus = result.body.previousStatus === 'pending' ? 'cancelled' : 'removed';
      const payload = { removedId: req.params.id, status: nextStatus };
      if (result.body.requesterId) broadcastToUser(result.body.requesterId, 'friend_request_updated', payload);
      if (result.body.recipientId) broadcastToUser(result.body.recipientId, 'friend_request_updated', payload);
    }
    return res.status(result.status).json(result.body);
  });

  app.post('/api/connections/:id/cancel', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Guests cannot manage friend connections.',
      });
    }
    const result = await deleteDurableConnection(authResult.verifiedUserId, req.params.id, dbEnv);
    if (result.status === 200 && result.body?.success) {
      const nextStatus = result.body.previousStatus === 'pending' ? 'cancelled' : 'removed';
      const payload = { removedId: req.params.id, status: nextStatus };
      if (result.body.requesterId) broadcastToUser(result.body.requesterId, 'friend_request_updated', payload);
      if (result.body.recipientId) broadcastToUser(result.body.recipientId, 'friend_request_updated', payload);
    }
    return res.status(result.status).json(result.body);
  });

  app.get('/api/profiles/:userId/preview', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }
    const result = await getSanitizedProfilePreview(
      authResult.verifiedUserId,
      authResult.isGuestCaller,
      req.params.userId,
      dbEnv
    );
    return res.status(result.status).json(result.body);
  });

  // Moderation & Restriction Status Endpoint
  app.get('/api/moderation/status', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ isRestricted: false, error: 'userId required.' });
    }
    const status = checkUserRestriction(userId);
    res.json(status);
  });

  app.get('/api/moderation/blocks', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const blocks = getBlockedUsers(userId);
    res.json({ success: true, blockedUsers: blocks });
  });

  app.post('/api/moderation/block', (req, res) => {
    const { blockerId, targetId, targetNickname, targetAvatar, blocked, reason } = req.body || {};
    if (!blockerId || !targetId) {
      return res.status(400).json({ success: false, error: 'blockerId and targetId required.' });
    }
    if (blocked === false) {
      removeBlockedUserEntry(blockerId, targetId);
      setUserBlock(blockerId, targetId, false);
      return res.json({ success: true, message: 'User unblocked.' });
    } else {
      addBlockedUserEntry({
        blockerId,
        targetId,
        targetNickname: targetNickname || 'User',
        targetAvatar: targetAvatar || '👤',
        reason,
      });
      setUserBlock(blockerId, targetId, true);
      return res.json({ success: true, message: 'User blocked.' });
    }
  });

  // User Block & Mute Operations (Server-Side Enforced)
  app.get('/api/users/:userId/blocks', (req, res) => {
    const { userId } = req.params;
    const blocks = getBlockedUsers(userId);
    res.json({ success: true, blocks });
  });

  app.post('/api/users/block', (req, res) => {
    const { blockerId, targetId, targetNickname, targetAvatar, reason } = req.body || {};
    if (!blockerId || !targetId) {
      return res.status(400).json({ success: false, error: 'blockerId and targetId required.' });
    }
    // Update both community blocked entries and realtime hub memory
    addBlockedUserEntry({
      blockerId,
      targetId,
      targetNickname: targetNickname || 'User',
      targetAvatar: targetAvatar || '👤',
      reason,
    });
    setUserBlock(blockerId, targetId, true);
    res.json({ success: true, message: `User ${targetNickname || targetId} blocked.` });
  });

  app.post('/api/users/unblock', (req, res) => {
    const { blockerId, targetId } = req.body || {};
    if (!blockerId || !targetId) {
      return res.status(400).json({ success: false, error: 'blockerId and targetId required.' });
    }
    removeBlockedUserEntry(blockerId, targetId);
    setUserBlock(blockerId, targetId, false);
    res.json({ success: true, message: `User unblocked.` });
  });

  // Check unique username availability
  app.get('/api/users/check-username', (req, res) => {
    const username = ((req.query.username as string) || '').trim().toLowerCase();
    if (!username || username.length < 3) {
      return res.status(400).json({ available: false, error: 'Username must be at least 3 characters.' });
    }
    const reserved = ['admin', 'moderator', 'system', 'root', 'chatlustora', 'official', 'support', 'help'];
    if (reserved.includes(username)) {
      return res.json({ available: false, error: 'Username is reserved by platform.' });
    }
    // Valid format: alphanumeric and underscore
    if (!/^[a-zA-Z0-9_]+$/.test(username)) {
      return res.json({ available: false, error: 'Username can only contain letters, numbers, and underscores.' });
    }
    res.json({ available: true });
  });

  // User Data Access & Export (GDPR / Right of Access)
  app.get('/api/auth/data-export', (req, res) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    const data = exportUserData(userId);
    res.json({ success: true, export: data });
  });

  // Account Deletion & Permanent Purge
  app.post('/api/auth/delete-account', async (req, res) => {
    const { userId } = req.body || {};
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId required.' });
    }
    
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
    if (userId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });

    const result = purgeUserData(userId);
    res.json(result);
  });

  // ---------------------------------------------------------------------------
  // ADMIN & MODERATOR AUTHENTICATION ENDPOINTS
  // ---------------------------------------------------------------------------
  const loginAttemptsMap = new Map<string, { count: number; resetAt: number }>();
  const defaultModHash = bcrypt.hashSync('mod123456', 10);

  const validateExpressAdminCsrf = (req: express.Request, res: express.Response): boolean => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
    const cookies = parseCookies(req.headers.cookie);
    if (!cookies['admin_token']) return true;
    const origin = (req.headers.origin as string | undefined) || '';
    const referer = (req.headers.referer as string | undefined) || '';
    const host = (req.headers.host as string | undefined) || 'localhost:3000';
    const expectedOrigin = `http://${host}`;
    const expectedHttpsOrigin = `https://${host}`;
    if (origin) {
      if (origin === expectedOrigin || origin === expectedHttpsOrigin || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
        return true;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(403).json({ success: false, error: 'Forbidden: Cross-site request blocked.' });
      return false;
    }
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (refOrigin === expectedOrigin || refOrigin === expectedHttpsOrigin || refOrigin.startsWith('http://localhost:') || refOrigin.startsWith('http://127.0.0.1:')) {
          return true;
        }
      } catch {
        // invalid referer
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(403).json({ success: false, error: 'Forbidden: Invalid referer origin.' });
      return false;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(403).json({ success: false, error: 'Forbidden: Origin header required.' });
    return false;
  };

  app.get('/api/admin/me', adminAuthMiddleware('moderator'), (req, res) => {
    const adminUser = (req as any).adminUser;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json({
      success: true,
      user: {
        username: adminUser?.username || 'admin',
        role: adminUser?.role || 'admin',
        sessionStatus: 'active',
        issuedAt: adminUser?.iat ? new Date(adminUser.iat * 1000).toISOString() : undefined,
        expiresAt: adminUser?.exp ? new Date(adminUser.exp * 1000).toISOString() : undefined,
      },
    });
  });

  app.post('/api/admin/login', async (req, res) => {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';
    const now = Date.now();
    const record = loginAttemptsMap.get(ip);

    if (record && now < record.resetAt && record.count >= 5) {
      return res.status(429).json({
        success: false,
        error: 'Too many failed login attempts. Please try again in 15 minutes.',
      });
    }

    const { username, password } = req.body || {};
    const adminUser = process.env.ADMIN_USER;
    const adminHash = process.env.ADMIN_PASS_HASH;
    const superUser = process.env.SUPERUSER_USER || process.env.SUPER_USER_USER;
    const superHash = process.env.SUPERUSER_PASS_HASH || process.env.SUPER_USER_PASS_HASH;
    const modUser = process.env.MODERATOR_USER;
    const modHash = process.env.MODERATOR_PASS_HASH;
    const secret = process.env.JWT_SECRET;

    // Fail securely if environment variables are missing, weak, or default
    if (
      !secret ||
      secret.trim().length < 32 ||
      secret === 'fallback_secret' ||
      secret === 'change_me'
    ) {
      console.error('[Admin Auth] Missing or unsafe JWT_SECRET configuration.');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(500).json({
        success: false,
        error: 'Administrator authentication is not properly configured on this server.',
      });
    }

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(400).json({
        success: false,
        error: 'Username and password are required.',
      });
    }

    const cleanUser = username.trim();

    function verifyEnvCreds(expectedU?: string, expectedH?: string): boolean {
      if (!expectedU || !expectedU.trim() || !expectedH || !expectedH.trim()) return false;
      const uBufA = Buffer.from(cleanUser, 'utf8');
      const uBufB = Buffer.from(expectedU.trim(), 'utf8');
      const maxLen = Math.max(uBufA.length, uBufB.length);
      const paddedA = Buffer.alloc(maxLen);
      const paddedB = Buffer.alloc(maxLen);
      uBufA.copy(paddedA);
      uBufB.copy(paddedB);
      if (uBufA.length !== uBufB.length || !crypto.timingSafeEqual(paddedA, paddedB)) return false;
      try {
        return bcrypt.compareSync(password, expectedH.trim());
      } catch {
        return false;
      }
    }

    let authenticatedRole: 'super_user' | 'admin' | 'moderator' | null = null;
    let authenticatedUsername: string = cleanUser;

    if (verifyEnvCreds(superUser, superHash)) {
      authenticatedRole = 'super_user';
      authenticatedUsername = superUser!.trim();
    } else if (verifyEnvCreds(adminUser, adminHash)) {
      authenticatedRole = 'admin';
      authenticatedUsername = adminUser!.trim();
    } else if (verifyEnvCreds(modUser, modHash)) {
      authenticatedRole = 'moderator';
      authenticatedUsername = modUser!.trim();
    } else if (baseSupabaseUrl && (supabaseAnonKey || supabaseServiceKey)) {
      // Check database credentials for elevated staff (super_user / admin / moderator)
      try {
        const authRes = await fetch(`${baseSupabaseUrl}/auth/v1/token?grant_type=password`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: supabaseAnonKey || supabaseServiceKey,
          },
          body: JSON.stringify({ email: cleanUser, password }),
        });

        if (authRes.ok) {
          const authData = (await authRes.json().catch(() => null)) as any;
          if (authData?.user?.id) {
            const profRes = await fetch(
              `${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authData.user.id)}&select=role,nickname`,
              {
                headers: {
                  apikey: supabaseServiceKey || supabaseAnonKey,
                  Authorization: `Bearer ${supabaseServiceKey || supabaseAnonKey}`,
                },
              }
            );
            if (profRes.ok) {
              const profRows = (await profRes.json().catch(() => [])) as any[];
              const prof = Array.isArray(profRows) && profRows[0];
              if (prof && (prof.role === 'super_user' || prof.role === 'admin' || prof.role === 'moderator')) {
                authenticatedRole = prof.role;
                authenticatedUsername = prof.nickname || cleanUser;
              }
            }
          }
        }
      } catch (err) {
        console.error('[Admin Auth] Supabase staff verification error:', err);
      }
    }

    res.setHeader('Cache-Control', 'private, no-store');
    if (authenticatedRole) {
      loginAttemptsMap.delete(ip);
      const token = jwt.sign({ role: authenticatedRole, username: authenticatedUsername }, secret, {
        expiresIn: '2h',
        algorithm: 'HS256',
        issuer: 'chatlustora-auth',
        audience: 'chatlustora-admin',
      });

      res.cookie('admin_token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 2 * 60 * 60 * 1000,
      });

      return res.json({
        success: true,
        user: {
          username: authenticatedUsername,
          role: authenticatedRole,
        },
      });
    } else {
      if (!record || now > record.resetAt) {
        loginAttemptsMap.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
      } else {
        record.count++;
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid administrator credentials.',
      });
    }
  });

  app.post('/api/admin/logout', async (req, res) => {
    if (!validateExpressAdminCsrf(req, res)) return;
    res.setHeader('Cache-Control', 'private, no-store');
    const cookies = parseCookies(req.headers.cookie);
    const secret = process.env.JWT_SECRET;
    let auditRecorded: boolean | undefined = undefined;
    if (cookies['admin_token'] && secret && baseSupabaseUrl && supabaseServiceKey) {
      try {
        const decoded: any = jwt.verify(cookies['admin_token'], secret, {
          algorithms: ['HS256'],
          issuer: 'chatlustora-auth',
          audience: 'chatlustora-admin',
        });
        if (decoded?.role === 'admin') {
          const auditResult = await recordAdminAuditLog(
            baseSupabaseUrl,
            supabaseServiceKey,
            String(decoded.username || 'Admin'),
            'admin_logout',
            'admin_session',
            String(decoded.username || 'Admin'),
            { method: 'manual_logout' }
          );
          auditRecorded = auditResult.ok;
        }
      } catch {
        // Ignore expired/invalid cookie during logout clear
      }
    }
    res.clearCookie('admin_token', {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
    });
    res.json({
      success: true,
      ...(auditRecorded !== undefined ? { auditRecorded } : {}),
    });
  });

  app.post('/api/moderator/login', (req, res) => {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';
    const now = Date.now();
    const record = loginAttemptsMap.get(ip);

    if (record && now < record.resetAt && record.count >= 5) {
      return res.status(429).json({
        success: false,
        error: 'Too many failed login attempts. Please try again in 15 minutes.',
      });
    }

    const { username, password } = req.body || {};
    const expectedModUser = process.env.MODERATOR_USER || 'mod_admin';
    const expectedModHash = process.env.MODERATOR_PASS_HASH || defaultModHash;
    const secret = process.env.JWT_SECRET;

    if (!secret || secret === 'fallback_secret' || secret === 'change_me') {
      return res.status(500).json({
        success: false,
        error: 'Moderator authentication is not properly configured on this server.',
      });
    }

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Username and password are required.',
      });
    }

    const isUserValid = username === expectedModUser;
    let isPassValid = false;

    try {
      isPassValid = bcrypt.compareSync(password, expectedModHash);
    } catch (err) {
      isPassValid = false;
    }

    if (isUserValid && isPassValid) {
      loginAttemptsMap.delete(ip);
      const token = jwt.sign({ role: 'moderator', username: expectedModUser }, secret, {
        expiresIn: '2h',
        algorithm: 'HS256',
        issuer: 'chatlustora-auth',
        audience: 'chatlustora-admin',
      });

      res.cookie('admin_token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 2 * 60 * 60 * 1000,
      });

      return res.json({
        success: true,
        user: {
          username: expectedModUser,
          role: 'moderator',
        },
      });
    } else {
      if (!record || now > record.resetAt) {
        loginAttemptsMap.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
      } else {
        record.count++;
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid moderator credentials.',
      });
    }
  });

  app.post('/api/moderator/logout', (req, res) => {
    res.clearCookie('admin_token', {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
    });
    res.json({ success: true });
  });

  const bridgeGovernanceToExpress: express.RequestHandler = async (req, res, next) => {
    if (!validateExpressAdminCsrf(req, res)) return;
    try {
      const host = (req.headers.host as string) || 'localhost:3000';
      const targetUrl = new URL(req.originalUrl, `http://${host}`);
      const normalizedPath = targetUrl.pathname.replace(/\/+$/, '') || '/';
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const method = req.method.toUpperCase();
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const webReq = new Request(targetUrl.toString(), {
        method,
        headers,
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
      });
      const adminUser = (req as any).adminUser;
      const webRes = await handleWorkerAdminGovernanceRoute(webReq, targetUrl, normalizedPath, {
        baseSupabaseUrl,
        supabaseServiceKey,
        supabaseAnonKey,
        verifiedAdminUsername: String(adminUser?.username || 'Admin'),
        isDevMode: process.env.NODE_ENV !== 'production',
        env: process.env,
        getSettings: () => getPlatformSettings() as any,
        setSettings: (nextSettings) => {
          updatePlatformSettings(nextSettings, String(adminUser?.username || 'Admin'));
        },
      });
      const resolvedRes =
        webRes ||
        (await handleAdminVideoPlatformRoute(webReq, targetUrl, normalizedPath, {
          baseSupabaseUrl,
          supabaseServiceKey,
          verifiedAdminUsername: String(adminUser?.username || 'Admin'),
          isDevMode: process.env.NODE_ENV !== 'production',
          env: process.env as Record<string, any>,
          noStoreHeaders: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
        }));
      if (!resolvedRes) return next();
      res.setHeader('Cache-Control', 'private, no-store');
      resolvedRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const text = await resolvedRes.text();
      res.status(resolvedRes.status).send(text);
    } catch {
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(500).json({ success: false, error: 'Admin governance route failed.' });
    }
  };

  app.all('/api/admin/overview', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/health', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/members', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/members/*', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/moderators', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/moderators/*', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/super-users', adminAuthMiddleware('super_user'), bridgeGovernanceToExpress);
  app.all('/api/admin/super-users/*', adminAuthMiddleware('super_user'), bridgeGovernanceToExpress);
  app.all('/api/admin/broadcasts', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/broadcasts/*', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/videos', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/videos/*', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);
  app.all('/api/admin/audit-logs*', adminAuthMiddleware('admin'), bridgeGovernanceToExpress);

  const bridgePublicVideoToExpress: express.RequestHandler = async (req, res, next) => {
    try {
      const host = (req.headers.host as string) || 'localhost:3000';
      const targetUrl = new URL(req.originalUrl, `http://${host}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const method = req.method.toUpperCase();
      const hasBody = method !== 'GET' && method !== 'HEAD';
      let webBody: BodyInit | undefined = undefined;
      if (hasBody) {
        if (Buffer.isBuffer(req.body)) {
          webBody = new Uint8Array(req.body);
        } else if (req.body !== undefined) {
          webBody = JSON.stringify(req.body);
        }
      }
      const webReq = new Request(targetUrl.toString(), {
        method,
        headers,
        body: webBody,
      });
      const resolved = await handlePublicVideoPlatformRoute(webReq, targetUrl, {
        baseSupabaseUrl,
        supabaseServiceKey,
        supabaseAnonKey,
        isDevMode: process.env.NODE_ENV !== 'production',
        env: process.env as Record<string, any>,
        authenticateRequest: async (r) => {
          const authHeader = r.headers.get('authorization');
          const guestHeader = r.headers.get('x-guest-token') || undefined;
          const syntheticExpressReq: any = {
            headers: {
              ...(authHeader ? { authorization: authHeader } : {}),
            },
          };
          const authRes = await authenticateRequest(syntheticExpressReq, dbEnv, guestHeader);
          if ('errorCode' in authRes) {
            return {
              errorResponse: new Response(JSON.stringify({ success: false, error: authRes.error }), {
                status: authRes.errorCode,
                headers: { 'Content-Type': 'application/json' },
              }),
            };
          }
          if (authRes.isGuestCaller) {
            return {
              verifiedUserId: authRes.verifiedUserId,
              isGuestCaller: true,
              guestSession: authRes.guestSession,
              memberAgeDeclarationAccepted: Boolean(authRes.guestSession?.ageDeclarationAccepted),
              memberIs18Verified: false,
            };
          }
          let memberAgeDeclarationAccepted = false;
          let memberIs18Verified = false;
          if (baseSupabaseUrl && supabaseServiceKey) {
            try {
              const profileRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authRes.verifiedUserId)}&select=is_18_verified`,
                {
                  headers: {
                    apikey: supabaseServiceKey,
                    Authorization: `Bearer ${supabaseServiceKey}`,
                  },
                }
              );
              if (profileRes.ok) {
                const rows: any = await profileRes.json();
                memberIs18Verified = Boolean(Array.isArray(rows) && rows[0]?.is_18_verified === true);
              }
              const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
              if (bearer && supabaseAnonKey) {
                const userRes = await fetch(`${baseSupabaseUrl}/auth/v1/user`, {
                  headers: {
                    apikey: supabaseAnonKey,
                    Authorization: `Bearer ${bearer}`,
                  },
                });
                if (userRes.ok) {
                  const userData: any = await userRes.json();
                  memberAgeDeclarationAccepted = Boolean(
                    userData?.user_metadata?.ageDeclarationAccepted === true ||
                      userData?.user_metadata?.age_declaration_accepted === true
                  );
                }
              }
            } catch {
              // Fail closed on verification
            }
          }
          return {
            verifiedUserId: authRes.verifiedUserId,
            isGuestCaller: false,
            memberAgeDeclarationAccepted,
            memberIs18Verified,
          };
        },
        enforceActiveAccountStanding: async () => ({ allowed: true }),
        isAuthorizedForAdultRoom: (authResult) => {
          if (authResult.isGuestCaller) {
            return Boolean(authResult.guestSession?.ageDeclarationAccepted === true);
          }
          return Boolean(
            authResult.memberAgeDeclarationAccepted === true || authResult.memberIs18Verified === true
          );
        },
        checkAdminCookieOrHeader: async (r) => {
          try {
            const cookies = parseCookies(r.headers.get('cookie') || '');
            const authH = r.headers.get('authorization');
            const token =
              cookies['admin_token'] || (authH && authH.startsWith('Bearer ') ? authH.slice(7).trim() : null);
            const secret = process.env.JWT_SECRET;
            if (!token || !secret) return null;
            const decoded: any = jwt.verify(token, secret, {
              algorithms: ['HS256'],
              issuer: 'chatlustora-auth',
              audience: 'chatlustora-admin',
            });
            if (decoded?.role === 'admin' || decoded?.role === 'super_admin') {
              return String(decoded?.username || 'Admin');
            }
            return null;
          } catch {
            return null;
          }
        },
      });
      if (!resolved) return next();
      resolved.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const buf = Buffer.from(await resolved.arrayBuffer());
      res.status(resolved.status).send(buf);
    } catch {
      res.status(500).json({ success: false, error: 'Video platform endpoint failed.' });
    }
  };

  app.all('/api/videos', bridgePublicVideoToExpress);
  app.all('/api/videos/*', express.raw({ type: 'multipart/form-data', limit: '100mb' }), bridgePublicVideoToExpress);

  app.get(['/sitemap.xml', '/sitemap-videos.xml'], async (req, res) => {
    try {
      const host = (req.headers.host as string) || 'localhost:3000';
      const proto = (req.headers['x-forwarded-proto'] as string) || 'https';
      const targetUrl = new URL(req.originalUrl, `${proto}://${host}`);
      const webReq = new Request(targetUrl.toString(), { method: 'GET' });
      const webRes = await handleDynamicSitemapRequest(targetUrl.pathname, {
        baseSupabaseUrl,
        supabaseServiceKey,
      });
      if (!webRes) {
        return res.status(404).type('text/plain').send('Sitemap not found');
      }
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const text = await webRes.text();
      res.status(webRes.status).send(text);
    } catch {
      res.status(500).type('text/plain').send('Failed to generate sitemap');
    }
  });

  // ---------------------------------------------------------------------------
  // PHASE 7: COMMUNITY FORUM ENDPOINTS
  // ---------------------------------------------------------------------------
  app.get('/api/forum/topics', (req, res) => {
    const category = (req.query.category as string) || 'all';
    const query = (req.query.q as string) || '';
    const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 10;

    const data = getForumTopics({ category, query, page, limit });
    res.json({ success: true, ...data });
  });

  app.get('/api/forum/topics/:id', (req, res) => {
    const topic = getForumTopicById(req.params.id);
    if (!topic) {
      return res.status(404).json({ success: false, error: 'Topic not found.' });
    }
    res.json({ success: true, topic });
  });

  app.post('/api/forum/topics', async (req, res) => {
    const { authorId, authorNickname, authorAvatar, title, category, categoryLabel, content } = req.body || {};
    if (!authorId || !title || !content) {
      return res.status(400).json({ success: false, error: 'Missing required topic fields.' });
    }

    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
    if (authorId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });

    const result = createForumTopic({
      authorId,
      authorNickname: authResult.guestSession?.nickname || authorNickname || 'Anonymous',
      authorAvatar: authResult.guestSession?.avatar || authorAvatar || '⚡',
      authorRole: 'user',
      title,
      category: category || 'general',
      categoryLabel: categoryLabel || { en: 'General', bn: 'সাধারণ' },
      content,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  app.post('/api/forum/topics/:id/reply', async (req, res) => {
    const { authorId, authorNickname, authorAvatar, content } = req.body || {};
    if (!authorId || !content) {
      return res.status(400).json({ success: false, error: 'Author and content required.' });
    }

    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
    if (authorId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });

    const result = replyToForumTopic({
      topicId: req.params.id,
      authorId,
      authorNickname: authResult.guestSession?.nickname || authorNickname || 'User',
      authorAvatar: authResult.guestSession?.avatar || authorAvatar || '💬',
      authorRole: 'user',
      content,
    });

    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  app.put('/api/forum/topics/:id', async (req, res) => {
    const { authorId, title, content } = req.body || {};
    
    let effectiveRole: 'user' | 'moderator' | 'admin' = 'user';
    let authenticatedUserId: string | null = null;

    const cookies = parseCookies(req.headers.cookie);
    const staffToken = cookies['admin_token'] || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : undefined);
    const secret = process.env.JWT_SECRET;

    if (staffToken && secret && secret !== 'fallback_secret' && secret !== 'change_me') {
      try {
        const decoded = jwt.verify(staffToken, secret, {
          algorithms: ['HS256'],
          issuer: 'chatlustora-auth',
          audience: 'chatlustora-admin',
        }) as any;
        if (decoded?.role === 'admin' || decoded?.role === 'moderator') {
          effectiveRole = decoded.role;
        }
      } catch {
        // Staff token invalid
      }
    }

    if (effectiveRole === 'user') {
      const authResult = await authenticateRequest(req, dbEnv);
      if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
      if (authorId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });
      authenticatedUserId = authResult.verifiedUserId;
    }

    const result = editForumTopic({
      topicId: req.params.id,
      authorId: authenticatedUserId || authorId,
      authorRole: effectiveRole,
      title,
      content,
    });
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  app.post('/api/forum/topics/:id/lock', adminAuthMiddleware('moderator'), (req, res) => {
    const { isLocked } = req.body || {};
    const role = (req as any).adminUser?.role || 'moderator';
    const result = toggleLockForumTopic(req.params.id, Boolean(isLocked), role);
    if (!result.success) {
      return res.status(403).json(result);
    }
    res.json(result);
  });

  app.post('/api/forum/topics/:id/pin', adminAuthMiddleware('moderator'), (req, res) => {
    const { isPinned } = req.body || {};
    const role = (req as any).adminUser?.role || 'moderator';
    const result = togglePinForumTopic(req.params.id, Boolean(isPinned), role);
    if (!result.success) {
      return res.status(403).json(result);
    }
    res.json(result);
  });

  app.delete('/api/forum/topics/:id', async (req, res) => {
    const authorId = req.query.authorId as string;
    
    let effectiveRole: 'user' | 'moderator' | 'admin' = 'user';
    let authenticatedUserId: string | null = null;

    const cookies = parseCookies(req.headers.cookie);
    const staffToken = cookies['admin_token'] || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : undefined);
    const secret = process.env.JWT_SECRET;

    if (staffToken && secret && secret !== 'fallback_secret' && secret !== 'change_me') {
      try {
        const decoded = jwt.verify(staffToken, secret, {
          algorithms: ['HS256'],
          issuer: 'chatlustora-auth',
          audience: 'chatlustora-admin',
        }) as any;
        if (decoded?.role === 'admin' || decoded?.role === 'moderator') {
          effectiveRole = decoded.role;
        }
      } catch {
        // Staff token invalid
      }
    }

    if (effectiveRole === 'user') {
      const authResult = await authenticateRequest(req, dbEnv);
      if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
      if (authorId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });
      authenticatedUserId = authResult.verifiedUserId;
    }

    const result = deleteForumTopic(req.params.id, authenticatedUserId || authorId, effectiveRole);
    if (!result.success) {
      return res.status(403).json(result);
    }
    res.json(result);
  });

  app.delete('/api/forum/replies/:id', async (req, res) => {
    const authorId = req.query.authorId as string;
    
    let effectiveRole: 'user' | 'moderator' | 'admin' = 'user';
    let authenticatedUserId: string | null = null;

    const cookies = parseCookies(req.headers.cookie);
    const staffToken = cookies['admin_token'] || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : undefined);
    const secret = process.env.JWT_SECRET;

    if (staffToken && secret && secret !== 'fallback_secret' && secret !== 'change_me') {
      try {
        const decoded = jwt.verify(staffToken, secret, {
          algorithms: ['HS256'],
          issuer: 'chatlustora-auth',
          audience: 'chatlustora-admin',
        }) as any;
        if (decoded?.role === 'admin' || decoded?.role === 'moderator') {
          effectiveRole = decoded.role;
        }
      } catch {
        // Staff token invalid
      }
    }

    if (effectiveRole === 'user') {
      const authResult = await authenticateRequest(req, dbEnv);
      if ('errorCode' in authResult) return res.status(authResult.errorCode).json(authResult);
      if (authorId !== authResult.verifiedUserId) return res.status(403).json({ error: 'Identity mismatch.' });
      authenticatedUserId = authResult.verifiedUserId;
    }

    const result = deleteForumReply(req.params.id, authenticatedUserId || authorId, effectiveRole);
    if (!result.success) {
      return res.status(403).json(result);
    }
    res.json(result);
  });

  app.post('/api/forum/replies/:id/moderate', adminAuthMiddleware('moderator'), (req, res) => {
    const { status, reason } = req.body || {};
    const result = moderateForumReply(req.params.id, status, (req as any).adminUser?.username || 'Staff', reason);
    res.json({ success: result });
  });

  // ---------------------------------------------------------------------------
  // PHASE 8: COMMUNITY BLOG & GUIDES
  // ---------------------------------------------------------------------------
  app.get('/api/blog/articles', (req, res) => {
    res.json({ success: true, articles: getBlogArticles() });
  });

  app.get('/api/blog/articles/:slug', (req, res) => {
    const article = getBlogArticleBySlug(req.params.slug);
    if (!article) return res.status(404).json({ success: false, error: 'Article not found.' });
    res.json({ success: true, article });
  });

  app.post('/api/blog/articles', adminAuthMiddleware('admin'), (req, res) => {
    const article = saveBlogArticle(req.body || {});
    res.json({ success: true, article });
  });

  app.delete('/api/blog/articles/:slug', adminAuthMiddleware('admin'), (req, res) => {
    const success = deleteBlogArticle(req.params.slug);
    res.json({ success });
  });

  app.post('/api/blog/articles/:slug/comments', async (req, res) => {
    const { nickname, content } = req.body || {};
    const result = addBlogComment(req.params.slug, { nickname, content });
    res.json({ success: !!result, comment: result });
  });

  app.put('/api/blog/comments/:id', adminAuthMiddleware('moderator'), (req, res) => {
    const { status } = req.body || {};
    const success = moderateBlogComment(req.params.id, status);
    res.json({ success });
  });

  app.delete('/api/blog/comments/:id', adminAuthMiddleware('moderator'), (req, res) => {
    const success = deleteBlogComment(req.params.id);
    res.json({ success });
  });

  app.get('/api/community/guides', (req, res) => {
    res.json({ success: true, guides: getCommunityGuides() });
  });

  app.get('/api/community/guides/:slug', (req, res) => {
    const guide = getCommunityGuideBySlug(req.params.slug);
    if (!guide) return res.status(404).json({ success: false, error: 'Guide not found.' });
    res.json({ success: true, guide });
  });

  app.put('/api/community/guides/:slug', adminAuthMiddleware('admin'), (req, res) => {
    const guide = updateCommunityGuide(req.params.slug, req.body || {});
    res.json({ success: !!guide, guide });
  });

  // ---------------------------------------------------------------------------
  // DYNAMIC ROOMS CATALOG & MODERATION
  // ---------------------------------------------------------------------------
  app.get('/api/admin/rooms', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, rooms: getDynamicRoomsCatalog() });
  });

  app.post('/api/admin/rooms', adminAuthMiddleware('admin'), (req, res) => {
    const room = createDynamicRoom(req.body || {});
    res.json({ success: true, room });
  });

  app.put('/api/admin/rooms/:id', adminAuthMiddleware('admin'), (req, res) => {
    const room = updateDynamicRoom(req.params.id, req.body || {});
    if (!room) return res.status(404).json({ success: false });
    res.json({ success: true, room });
  });

  app.delete('/api/admin/rooms/:id', adminAuthMiddleware('admin'), (req, res) => {
    const success = deleteDynamicRoom(req.params.id);
    res.json({ success });
  });

  // ---------------------------------------------------------------------------
  // ADDITIONAL ADMIN & MODERATION ENDPOINTS
  // ---------------------------------------------------------------------------
  app.get('/api/admin/reports', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, reports: getPlatformReports() });
  });

  app.patch('/api/admin/reports/:id', adminAuthMiddleware('moderator'), (req, res) => {
    const { status, actionTaken, moderatorNotes } = req.body || {};
    const success = updateReportStatus(req.params.id, status, actionTaken, (req as any).adminUser?.username || 'Staff', moderatorNotes);
    res.json({ success });
  });

  app.post('/api/admin/restrictions', adminAuthMiddleware('moderator'), (req, res) => {
    const result = imposeUserRestriction(req.body || {}, (req as any).adminUser?.username || 'Staff');
    res.json({ success: !!result, restriction: result });
  });

  app.get('/api/admin/restrictions', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, restrictions: getUserRestrictions() });
  });

  app.post('/api/admin/restrictions/:id/lift', adminAuthMiddleware('moderator'), (req, res) => {
    const success = liftUserRestriction(req.params.id, (req as any).adminUser?.username || 'Staff', req.body.reason);
    res.json({ success });
  });

  app.post('/api/moderation/appeals', async (req, res) => {
    const result = submitAppeal(req.body || {});
    res.json({ success: !!result, appeal: result });
  });

  app.get('/api/admin/appeals', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, appeals: getModerationAppeals() });
  });

  app.post('/api/admin/appeals/:id/review', adminAuthMiddleware('moderator'), (req, res) => {
    const { status, notes } = req.body || {};
    const success = reviewAppeal(req.params.id, status, (req as any).adminUser?.username || 'Staff', notes);
    res.json({ success });
  });

  app.get('/api/admin/audit-logs', adminAuthMiddleware('admin'), (req, res) => {
    const auditLogs = getModerationAuditLogs();
    res.json({ success: true, auditLogs, logs: auditLogs });
  });

  app.get('/api/admin/settings', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, settings: getPlatformSettings() });
  });

  app.post('/api/admin/settings', adminAuthMiddleware('admin'), (req, res) => {
    const settings = updatePlatformSettings(req.body || {}, (req as any).adminUser?.username || 'Admin');
    res.json({ success: true, settings });
  });

  app.get('/api/chat/rooms/:roomId/moderators', (req, res) => {
    res.json({ success: true, moderators: getRoomModerators(req.params.roomId) });
  });

  app.post('/api/chat/rooms/:roomId/moderators', adminAuthMiddleware('admin'), (req, res) => {
    const success = assignRoomModerator(req.params.roomId, req.body.userId, req.body.nickname);
    res.json({ success });
  });

  app.delete('/api/chat/rooms/:roomId/moderators/:userId', adminAuthMiddleware('admin'), (req, res) => {
    const success = revokeRoomModerator(req.params.roomId, req.params.userId);
    res.json({ success });
  });

  // ---------------------------------------------------------------------------
  // MEDIA ENDPOINTS
  // ---------------------------------------------------------------------------
  app.post('/api/media/upload', async (req, res) => {
    const result = validateMediaUpload(req.body || {});
    res.status(result.valid ? 200 : 400).json(result);
  });

  app.get('/api/media/list', adminAuthMiddleware('moderator'), (req, res) => {
    res.json({ success: true, media: getMediaList((req as any).adminUser?.role) });
  });

  app.delete('/api/media/:id', adminAuthMiddleware('moderator'), (req, res) => {
    const success = removeMediaUpload(req.params.id, (req as any).adminUser?.role);
    res.json({ success });
  });

  app.post('/api/media/:id/flag', (req, res) => {
    const success = flagMediaUpload(req.params.id);
    res.json({ success });
  });

  // ---------------------------------------------------------------------------
  // PROFILE AVATAR ENDPOINTS (Dev & Test parity with Cloudflare Workers)
  // ---------------------------------------------------------------------------
  app.post('/api/profile/avatar/upload', express.raw({ type: () => true, limit: '6mb' }), async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    try {
      const rawBody = req.body;
      if (!rawBody || (Buffer.isBuffer(rawBody) && rawBody.length === 0)) {
        return res.status(400).json({ success: false, error: 'No file data provided.' });
      }

      let fileBytes: Uint8Array | null = null;
      let fileName = 'avatar.jpg';
      let mimeType = 'image/jpeg';

      const contentTypeHeader = (req.headers['content-type'] || '').toLowerCase();
      if (contentTypeHeader.includes('multipart/form-data')) {
        const syntheticResponse = new Response(rawBody, {
          headers: { 'Content-Type': req.headers['content-type'] || contentTypeHeader },
        });
        const formData = await syntheticResponse.formData();
        const fileField = formData.get('file');
        if (!fileField || typeof fileField === 'string' || typeof (fileField as any).arrayBuffer !== 'function') {
          return res.status(400).json({ success: false, error: 'No valid file provided in upload request.' });
        }
        const uploadedFile = fileField as File;
        fileName = uploadedFile.name || 'avatar.jpg';
        mimeType = uploadedFile.type || 'image/jpeg';
        fileBytes = new Uint8Array(await uploadedFile.arrayBuffer());
      } else {
        fileBytes = new Uint8Array(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody));
        fileName = (req.query.fileName as string) || (req.headers['x-file-name'] as string) || 'avatar.jpg';
        mimeType = contentTypeHeader || 'image/jpeg';
      }

      if (!fileBytes || fileBytes.byteLength === 0) {
        return res.status(400).json({ success: false, error: 'No file data provided.' });
      }

      if (fileBytes.byteLength > 5 * 1024 * 1024) {
        return res.status(413).json({ success: false, error: 'File exceeds 5 MB size limit.' });
      }

      const binValidation = validateMediaBinary({
        fileName,
        mimeType,
        bytes: fileBytes,
        imageOnly: true,
      });

      if (!binValidation.valid || !binValidation.canonicalMime || binValidation.category !== 'image') {
        return res.status(400).json({ success: false, error: binValidation.error || 'Invalid image file or unsupported format.' });
      }

      const userId = authResult.verifiedUserId;
      devAvatarStore.set(userId, {
        bytes: Buffer.from(fileBytes),
        contentType: binValidation.canonicalMime,
        updatedAt: new Date().toISOString(),
      });

      const avatarUrl = `/api/profile/avatar/${userId}?v=${Date.now()}`;
      if (authResult.isGuestCaller) {
        updateGuestAvatar(userId, avatarUrl);
      }

      // Update Supabase if configured
      if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
        if (authResult.isGuestCaller) {
          await fetch(`${dbEnv.supabaseUrl}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(userId)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
            body: JSON.stringify({ avatar: avatarUrl }),
          }).catch(() => {});
        } else {
          await fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
            body: JSON.stringify({ avatar_url: avatarUrl, updated_at: new Date().toISOString() }),
          }).catch(() => {});
        }
      }

      return res.json({ success: true, avatarUrl });
    } catch (err: any) {
      console.error('[Server] Avatar upload exception:', err);
      return res.status(500).json({ success: false, error: 'Internal error processing avatar upload.' });
    }
  });

  app.get('/api/profile/avatar/:userId', (req, res) => {
    const targetUserId = req.params.userId;
    const cleanUserId = targetUserId.split('?')[0];

    if (!cleanUserId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanUserId)) {
      return res.status(400).send('Invalid user identifier.');
    }

    const record = devAvatarStore.get(cleanUserId);
    if (!record) {
      return res.status(404).send('Avatar not found.');
    }

    res.setHeader('Content-Type', record.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(record.bytes);
  });

  app.post('/api/auth/profile/update', async (req, res) => {
    const authResult = await authenticateRequest(req, dbEnv);
    if ('errorCode' in authResult) {
      return res.status(authResult.errorCode).json({ success: false, error: authResult.error });
    }

    if (authResult.isGuestCaller) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Profile updates via this endpoint are restricted to registered members.',
      });
    }

    try {
      const { updates } = req.body || {};
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return res.status(400).json({ success: false, error: 'Bad Request: Missing update payload.' });
      }

      const allowedUpdates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };

      if (updates.nickname !== undefined) {
        if (typeof updates.nickname !== 'string' || updates.nickname.trim().length === 0) {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid nickname.' });
        }
        allowedUpdates.nickname = updates.nickname.trim().slice(0, 32);
      }
      if (updates.bio !== undefined) {
        if (typeof updates.bio !== 'string') {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid bio format.' });
        }
        allowedUpdates.bio = updates.bio.slice(0, 255);
      }
      if (updates.avatar !== undefined || updates.avatar_url !== undefined) {
        const rawAvatar = updates.avatar !== undefined ? updates.avatar : updates.avatar_url;
        if (rawAvatar === null || rawAvatar === '' || rawAvatar === '👤') {
          allowedUpdates.avatar_url = '👤';
        } else if (typeof rawAvatar === 'string') {
          const trimmed = rawAvatar.trim();
          if (trimmed.startsWith('/api/profile/avatar/')) {
            const expectedPath = `/api/profile/avatar/${encodeURIComponent(authResult.verifiedUserId)}`;
            const altExpectedPath = `/api/profile/avatar/${authResult.verifiedUserId}`;
            if (!trimmed.startsWith(expectedPath) && !trimmed.startsWith(altExpectedPath)) {
              return res.status(403).json({ success: false, error: 'Forbidden: Cannot set avatar to another user identifier.' });
            }
            allowedUpdates.avatar_url = trimmed.slice(0, 500);
          } else if (trimmed.length <= 8 && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('<') && !trimmed.includes(':') && !trimmed.includes('.')) {
            allowedUpdates.avatar_url = trimmed;
          } else {
            return res.status(400).json({ success: false, error: 'Bad Request: Invalid avatar format.' });
          }
        } else {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid avatar format.' });
        }
      }

      if (updates.safeFilterEnabled !== undefined) {
        if (typeof updates.safeFilterEnabled !== 'boolean') {
          return res.status(400).json({ success: false, error: 'Bad Request: safeFilterEnabled must be boolean.' });
        }
        allowedUpdates.safe_filter_enabled = updates.safeFilterEnabled;
      }
      if (updates.notificationSounds !== undefined) {
        if (typeof updates.notificationSounds !== 'boolean') {
          return res.status(400).json({ success: false, error: 'Bad Request: notificationSounds must be boolean.' });
        }
        allowedUpdates.notification_sounds = updates.notificationSounds;
      }
      if (updates.audioCallEnabled !== undefined) {
        if (typeof updates.audioCallEnabled !== 'boolean') {
          return res.status(400).json({ success: false, error: 'Bad Request: audioCallEnabled must be boolean.' });
        }
        allowedUpdates.audio_call_enabled = updates.audioCallEnabled;
      }
      if (updates.videoCallEnabled !== undefined) {
        if (typeof updates.videoCallEnabled !== 'boolean') {
          return res.status(400).json({ success: false, error: 'Bad Request: videoCallEnabled must be boolean.' });
        }
        allowedUpdates.video_call_enabled = updates.videoCallEnabled;
      }

      const metadataUpdates: Record<string, unknown> = {};
      let hasMetadataUpdates = false;
      if (updates.country !== undefined) {
        if (updates.country === null || updates.country === '') {
          metadataUpdates.country = null;
          hasMetadataUpdates = true;
        } else if (typeof updates.country === 'string') {
          const normalizedCty = normalizeCountryCode(updates.country);
          if (!normalizedCty) {
            return res.status(400).json({ success: false, error: 'Bad Request: Invalid country code.' });
          }
          metadataUpdates.country = normalizedCty;
          hasMetadataUpdates = true;
        } else {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid country format.' });
        }
      }
      if (updates.showCountry !== undefined) {
        if (typeof updates.showCountry !== 'boolean') {
          return res.status(400).json({ success: false, error: 'Bad Request: showCountry must be boolean.' });
        }
        metadataUpdates.showCountry = updates.showCountry;
        hasMetadataUpdates = true;
      }
      if (updates.callerTune !== undefined) {
        if (!isValidCallerTuneId(updates.callerTune)) {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid callerTune selection.' });
        }
        metadataUpdates.callerTune = updates.callerTune;
        hasMetadataUpdates = true;
      }
      if (updates.ringtone !== undefined) {
        if (!isValidRingtoneId(updates.ringtone)) {
          return res.status(400).json({ success: false, error: 'Bad Request: Invalid ringtone selection.' });
        }
        metadataUpdates.ringtone = updates.ringtone;
        hasMetadataUpdates = true;
      }

      if (Object.keys(allowedUpdates).length <= 1 && !hasMetadataUpdates) {
        return res.status(400).json({ success: false, error: 'Bad Request: No valid profile fields provided.' });
      }

      if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
        if (Object.keys(allowedUpdates).length > 1) {
          const patchRes = await fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authResult.verifiedUserId)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify(allowedUpdates),
          });
          if (!patchRes.ok) {
            return res.status(500).json({ success: false, error: `Profile update failed (HTTP ${patchRes.status}).` });
          }
        }

        if (hasMetadataUpdates) {
          const adminUserUrl = `${dbEnv.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(authResult.verifiedUserId)}`;
          const existingRes = await fetch(adminUserUrl, {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          });
          const existingUser: any = existingRes.ok ? await existingRes.json().catch(() => null) : null;
          const existingMeta =
            existingUser?.user_metadata && typeof existingUser.user_metadata === 'object'
              ? existingUser.user_metadata
              : {};
          const mergedMeta: Record<string, unknown> = { ...existingMeta };
          for (const [k, v] of Object.entries(metadataUpdates)) {
            if (v === null) {
              delete mergedMeta[k];
            } else {
              mergedMeta[k] = v;
            }
          }
          const metaRes = await fetch(adminUserUrl, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
            body: JSON.stringify({ user_metadata: mergedMeta }),
          });
          if (!metaRes.ok) {
            return res.status(500).json({ success: false, error: `Profile metadata update failed (HTTP ${metaRes.status}).` });
          }
        }
      }

      updateMemberAcrossRoomPresence(authResult.verifiedUserId, {
        ...(typeof allowedUpdates.nickname === 'string' ? { nickname: allowedUpdates.nickname } : {}),
        ...(typeof allowedUpdates.avatar_url === 'string' ? { avatar: allowedUpdates.avatar_url } : {}),
        ...(typeof metadataUpdates.showCountry === 'boolean' ? { showCountry: metadataUpdates.showCountry } : {}),
        ...(metadataUpdates.country === null
          ? { country: '' }
          : typeof metadataUpdates.country === 'string'
          ? { country: metadataUpdates.country }
          : {}),
      });

      return res.json({ success: true, message: 'Profile updated successfully.' });
    } catch (err: any) {
      console.error('[Server] Profile update exception:', err);
      return res.status(500).json({ success: false, error: 'Internal error updating profile.' });
    }
  });

  return app;
}

async function startServer() {
  const app = createExpressApp();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const isProd = process.env.NODE_ENV === 'production';

  // Periodically clean up expired guest sessions every 15 minutes
  setInterval(() => {
    cleanupExpiredSessions();
  }, 15 * 60 * 1000);

  // Serve static assets from public folder (logos, favicons, robots.txt, manifest.json)
  app.use(express.static(path.resolve(__dirname, 'public')));
  app.get('/robots.txt', (req, res) => {
    res.sendFile(path.resolve(__dirname, 'public', 'robots.txt'));
  });
  app.get('/ads.txt', (req, res) => {
    res.type('text/plain').sendFile(path.resolve(__dirname, 'public', 'ads.txt'));
  });

  // ---------------------------------------------------------------------------
  // VITE DEV MIDDLEWARE
  // ---------------------------------------------------------------------------
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, port: PORT },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[ChatLustora Backend] Server operational on http://0.0.0.0:${PORT}`);
  });
}

const isMainModule = Boolean(
  process.argv[1] && 
  (fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
   process.argv[1].endsWith('/server.ts') || 
   process.argv[1].endsWith('/server.js') || 
   process.argv[1] === 'server.ts' || 
   process.argv[1] === 'server.js') &&
  !process.argv[1].includes('test')
);

if (isMainModule) {
  startServer().catch((err) => {
    console.error('[ChatLustora Backend] Fatal startup error:', err);
    process.exit(1);
  });
}
