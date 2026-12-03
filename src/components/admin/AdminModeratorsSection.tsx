import React, { useState, useEffect, useCallback } from 'react';
import { ShieldCheck, UserPlus, PauseCircle, RotateCcw, Trash2, History, AlertTriangle } from 'lucide-react';
import { ROOMS_CONFIG } from '../../config/voxanexConfig';
import { adminControlService } from '../../services/adminControlService';
import { Modal } from '../ui/Modal';
import type { AdminAuditEntry, AdminMemberRecord, AdminModeratorRecord } from '../../types';

interface AdminModeratorsSectionProps {
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

export const AdminModeratorsSection: React.FC<AdminModeratorsSectionProps> = ({
  onUnauthorized,
  onFeedback,
}) => {
  const [moderators, setModerators] = useState<AdminModeratorRecord[]>([]);
  const [candidateMembers, setCandidateMembers] = useState<AdminMemberRecord[]>([]);
  const [schemaReady, setSchemaReady] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Assign modal
  const [assignOpen, setAssignOpen] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedRoomId, setSelectedRoomId] = useState('all');
  const [selectedGender, setSelectedGender] = useState<'male' | 'female' | 'other'>('other');
  const [submitting, setSubmitting] = useState(false);

  // Suspend / Revoke modal
  const [modAction, setModAction] = useState<{
    mod: AdminModeratorRecord;
    kind: 'suspend' | 'restore' | 'revoke';
  } | null>(null);
  const [actionReason, setActionReason] = useState('');

  // Activity modal
  const [activityTarget, setActivityTarget] = useState<AdminModeratorRecord | null>(null);
  const [activityLogs, setActivityLogs] = useState<AdminAuditEntry[]>([]);
  const [reviewedReportsCount, setReviewedReportsCount] = useState<number>(0);

  const loadModerators = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [modRes, membersRes] = await Promise.all([
      adminControlService.listModerators(),
      adminControlService.listMembers({ page: 1, pageSize: 50 }),
    ]);

    if (modRes.unauthorized || membersRes.unauthorized) {
      onUnauthorized();
      return;
    }

    if (!modRes.ok || !modRes.data) {
      setError(modRes.error || 'Failed to load moderators.');
      setModerators([]);
    } else {
      setModerators(modRes.data.moderators || []);
      setSchemaReady(modRes.data.schemaReady !== false);
    }

    if (membersRes.ok && membersRes.data) {
      setCandidateMembers(
        (membersRes.data.members || []).filter(
          (m) => m.role !== 'admin' && m.accountStatus === 'active'
        )
      );
    }
    setLoading(false);
  }, [onUnauthorized]);

  useEffect(() => {
    loadModerators();
  }, [loadModerators]);

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId.trim()) return;
    setSubmitting(true);
    const res = await adminControlService.assignModerator({
      userId: selectedUserId.trim(),
      roomId: selectedRoomId,
      gender: selectedGender,
    });
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to promote member to Moderator.');
      return;
    }
    setAssignOpen(false);
    setSelectedUserId('');
    onFeedback('success', 'Registered member assigned Moderator privileges.');
    loadModerators();
  };

  const handleModActionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modAction) return;
    const { mod, kind } = modAction;
    const identifier = mod.id.startsWith('prof_mod_') ? mod.userId : mod.id;
    setSubmitting(true);
    let res;
    if (kind === 'suspend') {
      res = await adminControlService.suspendModerator(identifier, actionReason.trim());
    } else if (kind === 'restore') {
      res = await adminControlService.restoreModerator(identifier);
    } else {
      res = await adminControlService.revokeModerator(identifier, actionReason.trim() || 'Revoked by Admin');
    }
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Moderator action failed.');
      return;
    }
    setModAction(null);
    setActionReason('');
    onFeedback('success', `Moderator ${mod.nickname} updated (${kind}). Underlying Member account preserved.`);
    loadModerators();
  };

  const openActivity = async (mod: AdminModeratorRecord) => {
    setActivityTarget(mod);
    setActivityLogs([]);
    const res = await adminControlService.getModeratorActivity(mod.userId);
    if (res.ok && res.data) {
      setActivityLogs(res.data.auditLogs || []);
      setReviewedReportsCount(res.data.reviewedReportsCount || 0);
    }
  };

  return (
    <div className="space-y-5">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Moderator Roster & Scoped Assignments</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Promote existing registered members into global or room-scoped moderators without creating duplicate accounts.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setAssignOpen(true)}
          className="inline-flex items-center gap-2 px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold cursor-pointer shrink-0"
        >
          <UserPlus className="w-4 h-4" />
          <span>Promote Member to Moderator</span>
        </button>
      </div>

      {!schemaReady && (
        <div className="p-4 rounded-lg bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            Schema table <span className="font-mono">public.moderator_assignments</span> has not been migrated yet. Apply{' '}
            <span className="font-mono">20261203000001_phase1_admin_governance_and_members.sql</span> to enable multi-room assignment records.
          </div>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-rose-950/40 border border-rose-800/70 text-rose-200 text-xs">
          {error}
        </div>
      )}

      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
                <th className="py-3 px-4">Moderator</th>
                <th className="py-3 px-4">Scope</th>
                <th className="py-3 px-4">Privilege Status</th>
                <th className="py-3 px-4">Assigned By</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && moderators.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    Loading moderators...
                  </td>
                </tr>
              ) : moderators.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    No moderators assigned yet.
                  </td>
                </tr>
              ) : (
                moderators.map((mod) => (
                  <tr key={mod.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0" />
                        <div>
                          <div className="font-semibold text-white">{mod.nickname}</div>
                          <div className="font-mono text-[11px] text-slate-500">{mod.userId}</div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-300">
                      {mod.roomId} · {mod.gender}
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded border font-mono text-[11px] uppercase ${
                          mod.status === 'active'
                            ? 'bg-emerald-950/60 border-emerald-700/50 text-emerald-300'
                            : 'bg-amber-950/60 border-amber-700/50 text-amber-300'
                        }`}
                      >
                        {mod.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-400">
                      {mod.assignedBy || 'Admin'}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => openActivity(mod)}
                          title="View Activity History"
                          className="p-1.5 rounded bg-slate-900 border border-slate-700 hover:border-cyan-500 text-slate-300 cursor-pointer"
                        >
                          <History className="w-3.5 h-3.5" />
                        </button>
                        {mod.status === 'suspended' ? (
                          <button
                            type="button"
                            onClick={() => {
                              setActionReason('');
                              setModAction({ mod, kind: 'restore' });
                            }}
                            title="Restore Moderator Privileges"
                            className="p-1.5 rounded bg-emerald-950/60 border border-emerald-700/60 text-emerald-300 cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setActionReason('');
                              setModAction({ mod, kind: 'suspend' });
                            }}
                            title="Suspend Moderator Privileges"
                            className="p-1.5 rounded bg-slate-900 border border-slate-700 hover:border-amber-500 text-amber-300 cursor-pointer"
                          >
                            <PauseCircle className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setActionReason('');
                            setModAction({ mod, kind: 'revoke' });
                          }}
                          title="Revoke Moderator Role (Preserve Member)"
                          className="p-1.5 rounded bg-rose-950/60 border border-rose-800/60 text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Assign Modal */}
      <Modal isOpen={assignOpen} onClose={() => setAssignOpen(false)} title="Assign Registered Member as Moderator">
        <form onSubmit={handleAssign} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Select Registered Member</label>
            {candidateMembers.length > 0 && (
              <select
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white mb-2"
              >
                <option value="">-- Choose active member --</option>
                {candidateMembers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.nickname} ({m.role}) — {m.id.slice(0, 8)}...
                  </option>
                ))}
              </select>
            )}
            <input
              type="text"
              required
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(e.target.value)}
              placeholder="Or paste registered member UUID..."
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white font-mono"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-slate-300 mb-1">Room Scope</label>
              <select
                value={selectedRoomId}
                onChange={(e) => setSelectedRoomId(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              >
                <option value="all">Global (All Rooms)</option>
                {ROOMS_CONFIG.map((r) => (
                  <option key={r.id} value={r.id}>{r.name.en}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-300 mb-1">Focus</label>
              <select
                value={selectedGender}
                onChange={(e) => setSelectedGender(e.target.value as any)}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              >
                <option value="other">All / General</option>
                <option value="female">Female Support</option>
                <option value="male">Male Support</option>
              </select>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setAssignOpen(false)}
              className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Assigning...' : 'Grant Moderator Role'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Suspend / Restore / Revoke Modal */}
      <Modal
        isOpen={Boolean(modAction)}
        onClose={() => setModAction(null)}
        title={modAction ? `${modAction.kind.toUpperCase()} MODERATOR · ${modAction.mod.nickname}` : 'Moderator Action'}
      >
        {modAction && (
          <form onSubmit={handleModActionSubmit} className="space-y-4 text-xs">
            <p className="text-slate-300">
              {modAction.kind === 'suspend'
                ? 'Suspending moderator privileges removes moderation authority while preserving their registered Member account.'
                : modAction.kind === 'revoke'
                ? 'Revoking moderator role returns the account to a standard Member without deleting member history.'
                : 'Restore active moderator privileges for this member.'}
            </p>
            {modAction.kind !== 'restore' && (
              <div>
                <label className="block font-semibold text-slate-300 mb-1">
                  Reason {modAction.kind === 'suspend' ? '(Required)' : '(Optional)'}
                </label>
                <textarea
                  rows={3}
                  required={modAction.kind === 'suspend'}
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                  className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
                />
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModAction(null)}
                className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                Confirm
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Activity Modal */}
      <Modal
        isOpen={Boolean(activityTarget)}
        onClose={() => setActivityTarget(null)}
        title={activityTarget ? `Moderator Activity · ${activityTarget.nickname}` : 'Moderator Activity'}
        maxWidth="xl"
      >
        <div className="space-y-3 text-xs">
          <div className="p-3 rounded bg-[#080D18] border border-slate-800 font-mono">
            Reviewed Safety Reports: <span className="text-cyan-400">{reviewedReportsCount}</span>
          </div>
          {activityLogs.length === 0 ? (
            <div className="text-slate-500 py-4 text-center">No recent audit actions logged for this moderator.</div>
          ) : (
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {activityLogs.map((log) => (
                <div key={log.id} className="p-2.5 rounded bg-[#080D18] border border-slate-800 flex justify-between gap-2">
                  <div>
                    <span className="font-mono text-violet-300">{log.action}</span>{' '}
                    <span className="text-slate-400">({log.targetType}:{log.targetId})</span>
                  </div>
                  <span className="font-mono text-[10px] text-slate-500">{new Date(log.timestamp).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
};
