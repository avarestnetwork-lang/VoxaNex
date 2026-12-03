import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  UserPlus,
  Edit3,
  Eye,
  Ban,
  CheckCircle2,
  UserX,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  AlertTriangle,
  Mail,
} from 'lucide-react';
import { adminControlService } from '../../services/adminControlService';
import { Modal } from '../ui/Modal';
import type { AdminAuditEntry, AdminMemberRecord, UserRestrictionRecord } from '../../types';

interface AdminMembersSectionProps {
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

export const AdminMembersSection: React.FC<AdminMembersSectionProps> = ({
  onUnauthorized,
  onFeedback,
}) => {
  const [members, setMembers] = useState<AdminMemberRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create Member modal (Invite-only, zero preset password)
  const [createOpen, setCreateOpen] = useState(false);
  const [createEmail, setCreateEmail] = useState('');
  const [createNickname, setCreateNickname] = useState('');
  const [createBio, setCreateBio] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Member Detail Modal
  const [detailMember, setDetailMember] = useState<AdminMemberRecord | null>(null);
  const [detailRestrictions, setDetailRestrictions] = useState<UserRestrictionRecord[]>([]);
  const [detailAudit, setDetailAudit] = useState<AdminAuditEntry[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Edit Safe Profile Modal
  const [editTarget, setEditTarget] = useState<AdminMemberRecord | null>(null);
  const [editForm, setEditForm] = useState({
    nickname: '',
    bio: '',
    avatar: '🛡️',
    safeFilterEnabled: true,
    notificationSounds: true,
    audioCallEnabled: true,
    videoCallEnabled: true,
    onlineVisibility: 'online' as 'online' | 'away' | 'stealth_invisible',
    allowDiscoverability: true,
    allowDirectMessages: 'everyone' as 'everyone' | 'connections_only' | 'nobody',
    is18Verified: false,
  });

  // Deactivate / Ban / Restore Action Modal
  const [actionTarget, setActionTarget] = useState<{
    member: AdminMemberRecord;
    kind: 'deactivate' | 'restore' | 'ban' | 'unban';
  } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [banType, setBanType] = useState<'suspended_24h' | 'suspended_7d' | 'suspended_30d' | 'banned_permanent'>('suspended_7d');

  const loadMembers = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await adminControlService.listMembers({
      q: searchQuery.trim() || undefined,
      role: roleFilter,
      status: statusFilter,
      page,
      pageSize: 15,
    });
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to load members.');
      setMembers([]);
    } else {
      setMembers(res.data.members || []);
      setTotal(res.data.pagination?.total ?? 0);
      setTotalPages(res.data.pagination?.totalPages ?? 1);
    }
    setLoading(false);
  }, [searchQuery, roleFilter, statusFilter, page, onUnauthorized]);

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    const res = await adminControlService.createMember({
      email: createEmail.trim(),
      nickname: createNickname.trim(),
      bio: createBio.trim(),
    });
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to invite member.');
      return;
    }
    setCreateOpen(false);
    setCreateEmail('');
    setCreateNickname('');
    setCreateBio('');
    onFeedback('success', res.data?.message || 'Member invited successfully via setup email.');
    loadMembers();
  };

  const openDetailModal = async (member: AdminMemberRecord) => {
    setDetailMember(member);
    setDetailRestrictions([]);
    setDetailAudit([]);
    setDetailLoading(true);
    const res = await adminControlService.getMemberDetail(member.id);
    setDetailLoading(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (res.ok && res.data) {
      setDetailMember(res.data.member);
      setDetailRestrictions(res.data.restrictionsHistory || []);
      setDetailAudit(res.data.auditHistory || []);
    }
  };

  const openEditModal = (member: AdminMemberRecord) => {
    setEditTarget(member);
    setEditForm({
      nickname: member.nickname,
      bio: member.bio || '',
      avatar: member.avatar || '🛡️',
      safeFilterEnabled: member.safeFilterEnabled,
      notificationSounds: member.notificationSounds,
      audioCallEnabled: member.audioCallEnabled,
      videoCallEnabled: member.videoCallEnabled,
      onlineVisibility: (['online', 'away', 'stealth_invisible'].includes(member.onlineVisibility)
        ? member.onlineVisibility
        : 'online') as 'online' | 'away' | 'stealth_invisible',
      allowDiscoverability: member.allowDiscoverability,
      allowDirectMessages: (['everyone', 'connections_only', 'nobody'].includes(member.allowDirectMessages)
        ? member.allowDirectMessages
        : 'everyone') as 'everyone' | 'connections_only' | 'nobody',
      is18Verified: member.is18Verified,
    });
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    setSubmitting(true);
    const res = await adminControlService.updateMemberProfile(editTarget.id, editForm);
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to update profile.');
      return;
    }
    setEditTarget(null);
    onFeedback('success', `Updated profile settings for ${editForm.nickname}.`);
    loadMembers();
  };

  const handleConfirmStandingAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionTarget) return;
    const { member, kind } = actionTarget;
    setSubmitting(true);
    let res;
    if (kind === 'deactivate') {
      res = await adminControlService.deactivateMember(member.id, actionReason.trim());
    } else if (kind === 'restore') {
      res = await adminControlService.restoreMember(member.id, actionReason.trim() || 'Restored by Admin');
    } else if (kind === 'ban') {
      res = await adminControlService.banMember(member.id, {
        type: banType,
        scope: 'all',
        reason: actionReason.trim(),
      });
    } else {
      res = await adminControlService.unbanMember(member.id, actionReason.trim() || 'Unbanned by Admin');
    }
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Action failed.');
      return;
    }
    setActionTarget(null);
    setActionReason('');
    onFeedback('success', `Member ${member.nickname} updated (${kind}).`);
    loadMembers();
  };

  const statusBadge = (status: AdminMemberRecord['accountStatus']) => {
    if (status === 'banned') return 'bg-rose-950/70 border-rose-700/60 text-rose-300';
    if (status === 'suspended') return 'bg-amber-950/70 border-amber-700/60 text-amber-300';
    if (status === 'deactivated') return 'bg-slate-900 border-slate-600 text-slate-400';
    return 'bg-emerald-950/60 border-emerald-700/50 text-emerald-300';
  };

  const roleBadge = (role: string) => {
    if (role === 'admin') return 'bg-rose-950/70 border-rose-700/60 text-rose-300';
    if (role === 'super_user') return 'bg-violet-950/70 border-violet-600/60 text-violet-300';
    if (role === 'moderator') return 'bg-cyan-950/70 border-cyan-700/60 text-cyan-300';
    return 'bg-slate-900 border-slate-700 text-slate-300';
  };

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-1 flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[210px] max-w-md">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setPage(1);
                setSearchQuery(e.target.value);
              }}
              placeholder="Search by nickname, UUID, or email..."
              className="w-full pl-9 pr-3 py-2 rounded bg-[#080D18] border border-slate-700/80 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-violet-500"
            />
          </div>
          <select
            value={roleFilter}
            onChange={(e) => {
              setPage(1);
              setRoleFilter(e.target.value);
            }}
            className="px-3 py-2 rounded bg-[#080D18] border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-violet-500"
          >
            <option value="all">All Roles</option>
            <option value="user">Member</option>
            <option value="moderator">Moderator</option>
            <option value="super_user">Super User</option>
            <option value="admin">Admin</option>
          </select>
          <select
            value={statusFilter}
            onChange={(e) => {
              setPage(1);
              setStatusFilter(e.target.value);
            }}
            className="px-3 py-2 rounded bg-[#080D18] border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-violet-500"
          >
            <option value="all">All Statuses</option>
            <option value="active">Active</option>
            <option value="deactivated">Deactivated</option>
            <option value="suspended">Suspended</option>
            <option value="banned">Banned</option>
          </select>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold cursor-pointer shrink-0"
        >
          <UserPlus className="w-4 h-4" />
          <span>Invite New Member</span>
        </button>
      </div>

      {error && (
        <div className="p-4 rounded-lg bg-rose-950/40 border border-rose-800/70 text-rose-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Table */}
      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
                <th className="py-3 px-4">Member</th>
                <th className="py-3 px-4">Role</th>
                <th className="py-3 px-4">Standing</th>
                <th className="py-3 px-4">Calling / 18+</th>
                <th className="py-3 px-4">Created</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && members.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    Loading registered members...
                  </td>
                </tr>
              ) : members.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No registered member accounts matched your filters.
                  </td>
                </tr>
              ) : (
                members.map((m) => (
                  <tr key={m.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <span className="text-base">{m.avatar}</span>
                        <div className="min-w-0">
                          <div className="font-semibold text-white truncate">{m.nickname}</div>
                          <div className="font-mono text-[11px] text-slate-500 truncate">
                            {m.email ? `${m.email} · ` : ''}{m.id}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <span className={`px-2 py-0.5 rounded border font-mono text-[11px] uppercase ${roleBadge(m.role)}`}>
                        {m.role}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span className={`px-2 py-0.5 rounded border font-mono text-[11px] uppercase ${statusBadge(m.accountStatus)}`}>
                        {m.accountStatus}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-400">
                      <span>{m.audioCallEnabled ? 'Audio' : 'No-Audio'}</span>
                      <span> / </span>
                      <span>{m.videoCallEnabled ? 'Video' : 'No-Video'}</span>
                      <span> · </span>
                      <span className={m.is18Verified ? 'text-cyan-400' : 'text-slate-500'}>
                        {m.is18Verified ? '18+' : 'Unverified'}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-400 tabular-nums">
                      {m.createdAt ? new Date(m.createdAt).toLocaleDateString() : '—'}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => openDetailModal(m)}
                          title="View Detail"
                          className="p-1.5 rounded bg-slate-900 border border-slate-700 hover:border-slate-500 text-slate-300 cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditModal(m)}
                          title="Edit Safe Profile Fields"
                          className="p-1.5 rounded bg-slate-900 border border-slate-700 hover:border-violet-500 text-slate-300 cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        {m.role !== 'admin' && (
                          <>
                            {m.accountStatus === 'deactivated' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setActionTarget({ member: m, kind: 'restore' });
                                }}
                                title="Restore Deactivated Member"
                                className="p-1.5 rounded bg-emerald-950/60 border border-emerald-700/60 text-emerald-300 hover:bg-emerald-900/60 cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setActionTarget({ member: m, kind: 'deactivate' });
                                }}
                                title="Soft Deactivate Member"
                                className="p-1.5 rounded bg-slate-900 border border-slate-700 hover:border-amber-500 text-amber-300 cursor-pointer"
                              >
                                <UserX className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {m.accountStatus === 'banned' || m.accountStatus === 'suspended' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setActionTarget({ member: m, kind: 'unban' });
                                }}
                                title="Unban / Lift Restriction"
                                className="p-1.5 rounded bg-emerald-950/60 border border-emerald-700/60 text-emerald-300 hover:bg-emerald-900/60 cursor-pointer"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setActionTarget({ member: m, kind: 'ban' });
                                }}
                                title="Ban or Suspend Member"
                                className="p-1.5 rounded bg-rose-950/60 border border-rose-800/60 text-rose-300 hover:bg-rose-900/60 cursor-pointer"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-3 border-t border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
          <span className="font-mono tabular-nums">
            Showing page {page} of {totalPages} ({total} total)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded bg-[#080D18] border border-slate-700 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="p-1.5 rounded bg-[#080D18] border border-slate-700 disabled:opacity-40 cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Invite Member Modal */}
      <Modal isOpen={createOpen} onClose={() => setCreateOpen(false)} title="Invite New Registered Member">
        <form onSubmit={handleCreateMember} className="space-y-4 text-xs">
          <div className="p-3 rounded bg-cyan-950/40 border border-cyan-800/60 text-cyan-200 flex items-start gap-2">
            <Mail className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <span>
              Security policy: New members are created via Supabase Auth Admin invitation emails so they set their own password. No default or admin-supplied password is ever used.
            </span>
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Email Address</label>
            <input
              type="email"
              required
              value={createEmail}
              onChange={(e) => setCreateEmail(e.target.value)}
              placeholder="member@example.com"
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Nickname (2–32 chars)</label>
            <input
              type="text"
              required
              minLength={2}
              maxLength={32}
              value={createNickname}
              onChange={(e) => setCreateNickname(e.target.value)}
              placeholder="Display nickname"
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Bio (optional)</label>
            <textarea
              rows={2}
              value={createBio}
              onChange={(e) => setCreateBio(e.target.value)}
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Sending Invite...' : 'Send Invite & Create Profile'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Member Detail Modal */}
      <Modal
        isOpen={Boolean(detailMember)}
        onClose={() => setDetailMember(null)}
        title={detailMember ? `Member Detail · ${detailMember.nickname}` : 'Member Detail'}
        maxWidth="2xl"
      >
        {detailMember && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded bg-[#080D18] border border-slate-800">
              <div><span className="text-slate-500">UUID:</span> <span className="font-mono text-slate-200">{detailMember.id}</span></div>
              <div><span className="text-slate-500">Email:</span> <span className="font-mono text-slate-200">{detailMember.email || 'Unavailable'}</span></div>
              <div><span className="text-slate-500">Role:</span> <span className="font-mono uppercase text-violet-300">{detailMember.role}</span></div>
              <div><span className="text-slate-500">Standing:</span> <span className="font-mono uppercase text-cyan-300">{detailMember.accountStatus}</span></div>
              <div><span className="text-slate-500">Audio/Video Call:</span> <span className="font-mono text-slate-200">{detailMember.audioCallEnabled ? 'On' : 'Off'} / {detailMember.videoCallEnabled ? 'On' : 'Off'}</span></div>
              <div><span className="text-slate-500">Visibility / DMs:</span> <span className="font-mono text-slate-200">{detailMember.onlineVisibility} / {detailMember.allowDirectMessages}</span></div>
              {detailMember.deactivationReason && (
                <div className="sm:col-span-2 text-amber-300">
                  Deactivation Reason: {detailMember.deactivationReason}
                </div>
              )}
            </div>

            {detailLoading ? (
              <div className="text-slate-500 py-3">Loading restriction and audit history...</div>
            ) : (
              <>
                <div>
                  <div className="font-semibold text-slate-300 mb-2">Restrictions History ({detailRestrictions.length})</div>
                  {detailRestrictions.length === 0 ? (
                    <div className="text-slate-500 p-2.5 rounded bg-[#080D18] border border-slate-800">No restrictions recorded.</div>
                  ) : (
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {detailRestrictions.map((r) => (
                        <div key={r.id} className="p-2.5 rounded bg-[#080D18] border border-slate-800 flex justify-between gap-2">
                          <div>
                            <span className="font-mono text-rose-300">{r.type}</span> — {r.reason}
                          </div>
                          <span className="font-mono text-[10px] text-slate-500 shrink-0">{r.active ? 'ACTIVE' : 'INACTIVE'}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="font-semibold text-slate-300 mb-2">Recent Governance Audit Trail ({detailAudit.length})</div>
                  {detailAudit.length === 0 ? (
                    <div className="text-slate-500 p-2.5 rounded bg-[#080D18] border border-slate-800">No audit entries for this account.</div>
                  ) : (
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {detailAudit.map((a) => (
                        <div key={a.id} className="p-2.5 rounded bg-[#080D18] border border-slate-800 flex justify-between gap-2">
                          <span><span className="font-mono text-cyan-300">{a.action}</span> by {a.actorNickname}</span>
                          <span className="font-mono text-[10px] text-slate-500">{new Date(a.timestamp).toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </Modal>

      {/* Edit Safe Profile Modal */}
      <Modal
        isOpen={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={editTarget ? `Edit Safe Profile · ${editTarget.nickname}` : 'Edit Member Profile'}
      >
        {editTarget && (
          <form onSubmit={handleSaveProfile} className="space-y-3.5 text-xs">
            <div className="p-2.5 rounded bg-[#080D18] border border-slate-800 text-slate-400">
              Role (<span className="font-mono text-slate-200">{editTarget.role}</span>) is read-only here. Use Moderator or Super User sections for role governance.
            </div>
            <div>
              <label className="block font-semibold text-slate-300 mb-1">Nickname</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={32}
                value={editForm.nickname}
                onChange={(e) => setEditForm({ ...editForm, nickname: e.target.value })}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-300 mb-1">Bio</label>
              <textarea
                rows={2}
                value={editForm.bio}
                onChange={(e) => setEditForm({ ...editForm, bio: e.target.value })}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-300 mb-1">Visibility</label>
                <select
                  value={editForm.onlineVisibility}
                  onChange={(e) => setEditForm({ ...editForm, onlineVisibility: e.target.value as any })}
                  className="w-full px-2.5 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
                >
                  <option value="online">Online</option>
                  <option value="away">Away</option>
                  <option value="stealth_invisible">Stealth Invisible</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-300 mb-1">Direct Messages</label>
                <select
                  value={editForm.allowDirectMessages}
                  onChange={(e) => setEditForm({ ...editForm, allowDirectMessages: e.target.value as any })}
                  className="w-full px-2.5 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
                >
                  <option value="everyone">Everyone</option>
                  <option value="connections_only">Connections Only</option>
                  <option value="nobody">Nobody</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1">
              {[
                { key: 'safeFilterEnabled', label: 'Safe Filter' },
                { key: 'notificationSounds', label: 'Notification Sounds' },
                { key: 'audioCallEnabled', label: 'Audio Calling' },
                { key: 'videoCallEnabled', label: 'Video Calling' },
                { key: 'allowDiscoverability', label: 'Discoverable' },
                { key: 'is18Verified', label: '18+ Verified' },
              ].map((toggle) => (
                <label key={toggle.key} className="flex items-center gap-2 p-2 rounded bg-[#080D18] border border-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean((editForm as any)[toggle.key])}
                    onChange={(e) => setEditForm({ ...editForm, [toggle.key]: e.target.checked })}
                  />
                  <span className="text-slate-300">{toggle.label}</span>
                </label>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Deactivate / Restore / Ban / Unban Modal */}
      <Modal
        isOpen={Boolean(actionTarget)}
        onClose={() => setActionTarget(null)}
        title={
          actionTarget
            ? `${actionTarget.kind.toUpperCase()} · ${actionTarget.member.nickname}`
            : 'Member Action'
        }
      >
        {actionTarget && (
          <form onSubmit={handleConfirmStandingAction} className="space-y-4 text-xs">
            {actionTarget.kind === 'deactivate' && (
              <div className="p-3 rounded bg-amber-950/40 border border-amber-800/60 text-amber-200">
                Soft deactivation blocks access while preserving existing message history, audit records, and relational integrity. Hard delete is disabled.
              </div>
            )}
            {actionTarget.kind === 'ban' && (
              <div>
                <label className="block font-semibold text-slate-300 mb-1">Sanction Type</label>
                <select
                  value={banType}
                  onChange={(e) => setBanType(e.target.value as any)}
                  className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
                >
                  <option value="suspended_24h">Temporary Suspension (24 Hours)</option>
                  <option value="suspended_7d">Temporary Suspension (7 Days)</option>
                  <option value="suspended_30d">Temporary Suspension (30 Days)</option>
                  <option value="banned_permanent">Permanent Account Ban</option>
                </select>
              </div>
            )}
            <div>
              <label className="block font-semibold text-slate-300 mb-1">
                Audit Reason {(actionTarget.kind === 'deactivate' || actionTarget.kind === 'ban') ? '(Required)' : '(Optional)'}
              </label>
              <textarea
                rows={3}
                required={actionTarget.kind === 'deactivate' || actionTarget.kind === 'ban'}
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                placeholder="Enter justification for immutable audit log..."
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActionTarget(null)}
                className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className={`px-4 py-2 rounded font-semibold text-white cursor-pointer disabled:opacity-50 ${
                  actionTarget.kind === 'ban' || actionTarget.kind === 'deactivate'
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                {submitting ? 'Applying...' : `Confirm ${actionTarget.kind}`}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};
