/**
 * Core type definitions for ChatLustora platform.
 * Phase 1: UI/UX, routing, client-side state, and Phase 2 backend preparation.
 */

export type AppLanguage = 'en' | 'bn';

export type CommunicationMode = 'text' | 'voice' | 'video';

export type RoomCategory =
  | 'bangla-adult'
  | 'bangladesh-random'
  | 'banglish-chat'
  | 'regional'
  | 'international'
  | 'english'
  | 'gaming-tech'
  | 'adult'
  | 'social';

export type RoomLanguage = 'bn' | 'en' | 'mixed' | 'hi' | 'ur' | 'de' | 'ta' | 'other';

export interface RoomRules {
  en: string[];
  bn: string[];
}

export interface Room {
  id: string;
  slug: string;
  name: {
    en: string;
    bn: string;
  };
  description: {
    en: string;
    bn: string;
  };
  category: RoomCategory;
  categoryLabel: {
    en: string;
    bn: string;
  };
  language: RoomLanguage;
  modes: CommunicationMode[];
  is18Plus: boolean;
  requiresAccount: boolean;
  region?: string;
  country?: string;
  flagUrl?: string;
  rules?: RoomRules;
  activeParticipants?: number;
  /** Status indicates readiness or Phase 2 Supabase connection requirement */
  backendStatus: 'ready_local_demo' | 'phase2_realtime_pending';
}

export type UserGender = 'male' | 'female' | 'couple' | 'other' | 'prefer_not_to_say';

export interface UserProfile {
  id: string;
  nickname: string;
  email?: string;
  isGuest: boolean;
  is18Verified: boolean;
  ageDeclarationAccepted?: boolean;
  verifiedAt?: string;
  verificationMethod?: 'self_declaration' | 'third_party_id' | 'pending';
  ageVerificationStatus?: AgeVerificationStatus;
  avatar: string;
  gender?: UserGender;
  age?: number;
  country?: string;
  showAge?: boolean;
  showGender?: boolean;
  showCountry?: boolean;
  bio?: string;
  interests?: string[];
  onlineVisibility?: 'online' | 'away' | 'stealth_invisible';
  allowDiscoverability?: boolean;
  allowDirectMessages?: 'everyone' | 'connections_only' | 'nobody';
  languagePreference: AppLanguage;
  audioDeviceId?: string;
  videoDeviceId?: string;
  safeFilterEnabled: boolean;
  notificationSounds: boolean;
  audioCallEnabled?: boolean;
  videoCallEnabled?: boolean;
  callerTune?: CallerTuneId;
  ringtone?: RingtoneId;
  role?: 'user' | 'moderator' | 'super_user' | 'admin';
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  roomId?: string;
  conversationId?: string;
  recipientId?: string;
  senderId: string;
  senderNickname: string;
  senderAvatar: string;
  content: string;
  mediaUrl?: string;
  mediaType?: 'gif' | 'image' | 'audio' | 'video' | 'document';
  linkPreview?: any;
  timestamp: string; // ISO 8601 string
  isSystem?: boolean;
  isDirect?: boolean;
  clientNonce?: string;
  status?: 'sending' | 'delivered' | 'failed';
}

export interface DirectConversation {
  id: string;
  partnerId: string;
  partnerNickname: string;
  partnerAvatar: string;
  partnerOnlineStatus: 'idle' | 'in_call' | 'offline_phase2';
  lastMessage: string;
  lastMessageTimestamp: string;
  unreadCount: number;
  partnerIsGuest?: boolean;
  partnerGender?: string;
}

export interface RandomMatchPreference {
  language: 'all' | 'bn' | 'en';
  mode: 'text' | 'voice' | 'video';
  interests: string[];
  safeModeOnly: boolean;
  adultGateAccepted: boolean;
}

export interface ForumReply {
  id: string;
  topicId: string;
  authorId: string;
  authorNickname: string;
  authorAvatar: string;
  authorRole?: 'user' | 'moderator' | 'admin';
  content: string;
  createdAt: string;
  isModeratorApproved?: boolean;
}

export interface ForumTopic {
  id: string;
  title: string;
  category: 'general' | 'banglish' | 'tech' | 'regional' | 'safety' | 'international';
  categoryLabel: { en: string; bn: string };
  authorId: string;
  author: string;
  authorAvatar: string;
  authorRole?: 'user' | 'moderator' | 'admin';
  repliesCount: number;
  viewsCount: number;
  lastActivity: string;
  createdAt: string;
  pinned?: boolean;
  isLocked?: boolean;
  content: string;
  replies?: ForumReply[];
}

export interface BlogComment {
  id: string;
  articleId: string;
  authorNickname: string;
  authorAvatar: string;
  content: string;
  createdAt: string;
  status: 'approved' | 'pending' | 'rejected';
}

export interface BlogArticle {
  id: string;
  slug: string;
  title: { en: string; bn: string };
  summary: { en: string; bn: string };
  content: { en: string; bn: string };
  category: string;
  tags?: string[];
  readTime: string;
  publishedAt: string;
  author: string;
  authorRole?: 'editor' | 'admin' | 'staff';
  status: 'draft' | 'published' | 'archived';
  comments?: BlogComment[];
}

export interface CommunityGuide {
  id: string;
  slug: string;
  title: { en: string; bn: string };
  summary: { en: string; bn: string };
  icon: string;
  category: 'onboarding' | 'safety' | 'privacy' | 'rules';
  lastUpdated: string;
  sections: {
    heading: { en: string; bn: string };
    body: { en: string; bn: string };
    doList?: { en: string[]; bn: string[] };
    dontList?: { en: string[]; bn: string[] };
  }[];
}

export interface AdminPlatformSettings {
  featureFlags: {
    randomMatchingEnabled: boolean;
    webRtcCallingEnabled: boolean;
    guestAccessEnabled: boolean;
    banglaAdultLoungeEnabled: boolean;
    publicRoomChatEnabled: boolean;
    communityForumEnabled: boolean;
  };
  rateLimits: {
    maxRoomMessagesPerMinute: number;
    maxDmsPerMinute: number;
    maxCallsPerFiveMinutes: number;
    maxGuestSessionsPerHour: number;
  };
  contentPolicy: {
    autoFilterOffensiveTerms: boolean;
    requireApprovalForForumPosts: boolean;
    quarantineAdultKeywords: boolean;
    strictAgeGateMandatory: boolean;
    requireThirdPartyAgeProof: boolean;
  };
  retention: {
    guestSessionRetentionHours: number;
    roomMessageRetentionDays: number;
    callLogRetentionDays: number;
    auditLogRetentionDays: number;
  };
}

export type ReportCategory =
  | 'harassment'
  | 'threats'
  | 'underage_suspicion'
  | 'hate_speech'
  | 'spam'
  | 'scam'
  | 'non_consensual_imagery'
  | 'exploitation'
  | 'illegal_content'
  | 'other';

export type ReportTargetType = 'user' | 'message' | 'profile' | 'room';

export interface SafetyReport {
  id: string;
  targetType: ReportTargetType;
  targetId: string;
  reportedTarget: string; // Nickname or Room Name
  reportedUserId?: string;
  reporterId?: string;
  reporterNickname?: string; // Anonymized to public
  category: ReportCategory;
  reasonText: string;
  evidenceSnapshot?: {
    textSnippet?: string;
    roomId?: string;
    messageId?: string;
    callId?: string;
    timestamp?: string;
  } | string;
  timestamp: string;
  status: 'received' | 'investigating' | 'action_taken' | 'resolved' | 'dismissed';
  actionTaken?: 'none' | 'warned' | 'muted' | 'suspended_24h' | 'suspended_7d' | 'banned_permanent' | 'room_locked';
  moderatorNotes?: string;
  reviewedBy?: string;
  reviewedAt?: string;
}

export type AgeVerificationStatus =
  | 'unverified'
  | 'pending'
  | 'verified_adult_18plus'
  | 'rejected_underage'
  | 'revoked';

export type AgeAssuranceProvider =
  | 'local_declaration_only'
  | 'persona_sandbox'
  | 'yoti_sandbox'
  | 'veriff_sandbox';

export interface AgeAssuranceConfig {
  minimumAge: number;
  selfDeclarationAllowed: boolean;
  thirdPartyProvider: AgeAssuranceProvider;
  strictEnforcement: boolean;
  disclaimerVersion: string;
  bangladeshLawsAcknowledged: boolean;
  internationalCompliance: {
    ukOnlineSafetyAct: boolean;
    avmsdCompliant: boolean;
    coppaStrict: boolean;
  };
}

export interface AgeAssuranceRecord {
  userId: string;
  status: AgeVerificationStatus;
  method: string;
  verifiedAt?: string;
  expiresAt?: string;
  providerReferenceId?: string;
  providerProofHash?: string; // Zero-knowledge cryptographic proof (no PII stored)
  notes?: string;
}

export interface ModerationAuditLog {
  id: string;
  actorId: string;
  actorNickname: string;
  actorRole: 'moderator' | 'admin' | 'system' | 'user';
  action:
    | 'impose_restriction'
    | 'lift_restriction'
    | 'resolve_report'
    | 'dismiss_report'
    | 'review_appeal'
    | 'update_platform_settings'
    | 'purge_data'
    | 'lock_room'
    | 'revoke_age_verification';
  targetType: string;
  targetId: string;
  details: Record<string, any>;
  timestamp: string;
}

export type RestrictionType =
  | 'warning'
  | 'muted'
  | 'suspended_24h'
  | 'suspended_7d'
  | 'suspended_30d'
  | 'banned_permanent';

export interface UserRestrictionRecord {
  id: string;
  userId: string;
  userNickname: string;
  type: RestrictionType;
  scope: 'all' | 'rooms' | 'direct_messages' | 'matching' | 'calls';
  reason: string;
  imposedBy: string;
  imposedAt: string;
  expiresAt?: string;
  active: boolean;
  liftedAt?: string;
  liftedBy?: string;
  liftReason?: string;
}

export interface ModerationAppeal {
  id: string;
  restrictionId: string;
  userId: string;
  userNickname: string;
  statement: string;
  createdAt: string;
  status: 'pending' | 'accepted' | 'rejected';
  reviewedBy?: string;
  reviewNotes?: string;
  reviewedAt?: string;
}

export type ConnectionRelationshipState =
  | 'self'
  | 'none'
  | 'outgoing_pending'
  | 'incoming_pending'
  | 'accepted'
  | 'blocked'
  | 'guest_unavailable';

export interface ParticipantProfilePreview {
  id: string;
  nickname: string;
  avatar: string;
  isGuest?: boolean;
  gender?: string;
  age?: number;
  country?: string;
  showAge?: boolean;
  showGender?: boolean;
  showCountry?: boolean;
  bio?: string;
  is18Verified?: boolean;
  isOnline?: boolean;
  onlineVisibility?: 'online' | 'away' | 'stealth_invisible';
  relationshipState?: ConnectionRelationshipState;
  connectionId?: string;
}

export interface UserConnection {
  id: string;
  requesterId: string;
  requesterNickname: string;
  requesterAvatar: string;
  requesterGender?: string;
  recipientId: string;
  recipientNickname: string;
  recipientAvatar: string;
  recipientGender?: string;
  status: 'pending' | 'accepted' | 'declined' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface BlockedUserEntry {
  targetId: string;
  targetNickname: string;
  targetAvatar: string;
  blockedAt: string;
  reason?: string;
}

export interface ModeratorAssignment {
  id: string;
  roomId: string;
  userId: string;
  username: string;
  gender: string;
  assignedAt: string;
}

export interface Phase2BackendConfig {
  supabaseConfigured: boolean;
  supabaseUrlPlaceholder: string;
  webrtcStunTurnConfigured: boolean;
  realtimeEngine: 'supabase_realtime_or_websocket';
}

export type MatchLifecycleState =
  | 'idle'
  | 'waiting'
  | 'matched'
  | 'connected'
  | 'disconnected';

export interface MatchParticipant {
  id: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  regionPool: string;
  interests: string[];
}

export interface MatchSession {
  matchId: string;
  conversationId: string;
  userA: MatchParticipant;
  userB: MatchParticipant;
  sharedInterests: string[];
  regionPool: string;
  language: string;
  status: 'matched' | 'connected' | 'disconnected';
  createdAt: number;
  endedAt?: number;
  endedBy?: string;
}

export interface QueueTicket {
  ticketId: string;
  userId: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  languagePref: 'all' | 'bn' | 'en';
  regionPool: 'bangladesh' | 'international' | 'any';
  interests: string[];
  is18Verified: boolean;
  status: 'waiting' | 'matched' | 'cancelled' | 'expired';
  matchId?: string;
  createdAt: number;
  lastHeartbeat: number;
}

export type CallMediaKind = 'audio' | 'video';

export type CallerTuneId = 'default' | 'instagram_style' | 'soft_pulse' | 'warm_chime' | 'gentle_marimba' | 'off';

export type RingtoneId = 'default' | 'crystal_bell' | 'modern_ring' | 'calm_chime' | 'off';

export type CallSessionStatus =
  | 'idle'
  | 'initiating'
  | 'ringing'
  | 'connecting'
  | 'active'
  | 'rejected'
  | 'missed'
  | 'ended'
  | 'failed';

export type CallOutcome =
  | 'declined'
  | 'busy'
  | 'connected_elsewhere'
  | 'accepted'
  | 'no_answer'
  | 'cancelled'
  | 'failed';

export interface CallParticipant {
  id: string;
  nickname: string;
  avatar: string;
  isGuest?: boolean;
}

export interface CallSessionData {
  callId: string;
  conversationId?: string;
  initiator: CallParticipant;
  callee: CallParticipant;
  mediaKind: CallMediaKind;
  status: CallSessionStatus;
  startedAt?: number;
  connectedAt?: number;
  endedAt?: number;
  durationSeconds?: number;
  endedReason?: string;
  outcome?: CallOutcome;
}

export interface WebRTCSignal {
  id: string;
  callId: string;
  senderId: string;
  receiverId: string;
  type: 'offer' | 'answer' | 'ice_candidate' | 'mute_state' | 'hangup';
  payload: any;
  timestamp: string;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface BroadcastPublishedTrack {
  trackName: string;
  mid?: string;
  kind: 'audio' | 'video';
}

export type BroadcastLifecycleStatus = 'connecting' | 'live' | 'reconnecting' | 'ended';

export interface RoomBroadcast {
  id: string;
  roomId: string;
  broadcasterId: string;
  broadcasterNickname: string;
  broadcasterAvatar: string;
  sessionId?: string;
  tracks?: BroadcastPublishedTrack[];
  status: BroadcastLifecycleStatus;
  startedAt: number;
  lastHeartbeatAt?: number;
  expiresAt?: number;
  viewerCount?: number;
  viewerCountAvailable?: boolean;
  sourceType?: 'camera' | 'local_video';
  videoFileName?: string;
  isLooping?: boolean;
}

export type BroadcastSessionStatus =
  | 'idle'
  | 'starting'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'ended'
  | 'unavailable'
  | 'error'
  | 'autoplay_blocked';

export type AdminSectionId =
  | 'overview'
  | 'members'
  | 'moderators'
  | 'super-users'
  | 'bans'
  | 'reports'
  | 'broadcasts'
  | 'videos'
  | 'dating'
  | 'shop'
  | 'blog-forum'
  | 'ads'
  | 'settings'
  | 'health'
  | 'audit-logs';

export interface AdminSessionUser {
  username: string;
  role: 'super_user' | 'admin' | 'moderator';
  sessionStatus?: string;
  issuedAt?: string;
  expiresAt?: string;
}

export interface AdminMemberRecord {
  id: string;
  nickname: string;
  email?: string | null;
  avatar: string;
  bio: string;
  role: 'user' | 'moderator' | 'super_user' | 'admin';
  accountStatus: 'active' | 'deactivated' | 'banned' | 'suspended';
  is18Verified: boolean;
  ageVerificationStatus?: string;
  safeFilterEnabled: boolean;
  notificationSounds: boolean;
  audioCallEnabled: boolean;
  videoCallEnabled: boolean;
  onlineVisibility: string;
  allowDiscoverability: boolean;
  allowDirectMessages: string;
  deletedAt: string | null;
  deactivatedAt?: string | null;
  deactivatedBy?: string | null;
  deactivationReason?: string | null;
  createdAt: string | null;
  updatedAt?: string | null;
  lastSignInAt?: string | null;
  emailConfirmedAt?: string | null;
  invitedAt?: string | null;
  activeRestriction?: UserRestrictionRecord | null;
}

export interface AdminAuditEntry {
  id: string;
  actorId: string;
  actorNickname: string;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string;
  details?: Record<string, any>;
  timestamp: string;
}

export interface AdminOverviewResponse {
  success: boolean;
  dbAvailable: boolean;
  counts: {
    totalMembers: number | null;
    activeMembers: number | null;
    deactivatedMembers: number | null;
    suspendedOrBannedCount: number | null;
    activeModerators: number | null;
    superUsersCount: number | null;
    pendingReports: number | null;
    pendingAppeals: number | null;
    activeBroadcasts: number | null;
  };
  recentActivity: AdminAuditEntry[];
  capabilities: Record<string, boolean>;
  unavailableModules: Array<{ id: string; label: string; reason: string }>;
}

export interface AdminHealthResponse {
  success: boolean;
  checkedAt: string;
  overallStatus: 'operational' | 'degraded';
  services: {
    worker: { ok: boolean; status: string; environment: string };
    supabaseDb: { configured: boolean; ok: boolean; status: string; latencyMs: number | null; httpStatus: number | null };
    supabaseAuthAdmin: { configured: boolean; ok: boolean; status: string; latencyMs: number | null; httpStatus: number | null };
    realtimeSfu: { configured: boolean; status: string };
    r2MediaStorage: { configured: boolean; status: string };
    guestSigningSecret: { configured: boolean; status: string };
  };
  schemaChecks: {
    profilesAccountStatusColumn: boolean;
    moderatorAssignmentsTable: boolean;
    superUserRoleEnum: boolean;
    userRestrictionsTable?: boolean;
    moderationAuditLogsTable?: boolean;
    migrationRequired: boolean;
    migrationFile: string;
  };
}

export interface AdminModeratorRecord {
  id: string;
  userId: string;
  username: string;
  nickname: string;
  email?: string | null;
  avatar: string;
  roomId: string;
  gender: string;
  status: 'active' | 'suspended' | 'revoked';
  role: string;
  accountStatus: string;
  assignedBy?: string | null;
  assignedAt: string;
  suspendedBy?: string | null;
  suspendedAt?: string | null;
  suspendReason?: string | null;
}

export interface VideoItem {
  id: string;
  uploaderId?: string;
  uploaderGuestId?: string;
  uploaderNickname: string;
  uploaderAvatar?: string;
  title: string;
  description: string;
  categorySlug: string;
  categoryName?: { en: string; bn: string };
  tags?: string[];
  seoTitle?: string;
  seoMetaDescription?: string;
  isShort?: boolean;
  likesCount?: number;
  dislikesCount?: number;
  commentsCount?: number;
  videoUrl: string;
  thumbnailUrl: string;
  durationSeconds?: number;
  viewCount: number;
  status: 'pending_review' | 'published' | 'rejected' | 'takedown';
  visibility?: 'public' | 'unlisted' | 'private';
  isFeatured?: boolean;
  isTrending?: boolean;
  uploaderAttestationAccepted?: boolean;
  createdAt: string;
  publishedAt?: string;
}

export interface VideoCategory {
  slug: string;
  name: { en: string; bn: string };
  description: { en: string; bn: string };
  icon?: string;
}

export interface VideoTag {
  slug: string;
  name: { en: string; bn: string };
  createdAt?: string;
}

export interface VideoPlatformSettings {
  playbackSpeedEnabled: boolean;
  pipEnabled: boolean;
  keyboardShortcutsEnabled: boolean;
  doubleTapSeekEnabled: boolean;
  autoPlayNext: boolean;
  heroH1: string;
  heroDescription: string;
  heroCtaLabel: string;
  seoTitle: string;
  seoMetaDescription: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface VideoComment {
  id: string;
  videoId: string;
  authorNickname: string;
  authorAvatar?: string;
  body: string;
  createdAt: string;
}

export interface VideoEngagementSummary {
  likesCount: number;
  dislikesCount: number;
  favoritesCount: number;
  commentsCount: number;
  creatorSubscribersCount: number;
  viewerReaction: 'like' | 'dislike' | null;
  viewerFavorited: boolean;
  viewerSubscribed: boolean;
  tablesAvailable: boolean;
}

export interface AdminBroadcastItem extends RoomBroadcast {
  endedReason?: string;
  room_id?: string;
  broadcaster_user_id?: string;
  broadcaster_nickname?: string;
  viewer_count?: number;
  created_at?: string;
}

export interface VideoAdSettings {
  enabled: boolean;
  vastUrl: string;
  preRollEnabled: boolean;
  midRollEnabled: boolean;
  midRollDelaySeconds: number;
  postRollEnabled: boolean;
  skipSeconds: number;
  frequency: string;
}



