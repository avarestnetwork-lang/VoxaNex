import React, { useState, useEffect, useCallback } from 'react';
import { Crown, Lock, UserPlus, ArrowDownCircle, AlertTriangle } from 'lucide-react';
import { adminControlService } from '../../services/adminControlService';
import { Modal } from '../ui/Modal';
import type { AdminAuditEntry, AdminMemberRecord } from '../../types';

interface AdminSuperUsersSectionProps {
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

export const AdminSuperUsersSection: React.FC<AdminSuperUsersSectionProps> = ({
  onUnauthorized,
  onFeedback,
}) => {
  const [superUsers, setSuperUsers] = useState<AdminMemberRecord[]>([]);
  const [history, setHistory] = useState<AdminAuditEntry[]>([]);
  const [candidates, setCandidates] = useState<AdminMemberRecord[]>([]);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [migrationFile, setMigrationFile] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteUserId, setPromoteUserId] = useState('');
  const [promoteReason, setPromoteReason] = useState('');
  const [downgradeTarget, setDowngradeTarget] = useState<AdminMemberRecord | null>(null);
  const [downgradeReason, setDowngradeReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadSuperUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [suRes, memRes] = await Promise.all([
      adminControlService.listSuperUsers(),
      adminControlService.listMembers({ page: 1, pageSize: 50 }),
    ]);

    if (suRes.unauthorized || memRes.unauthorized) {
      onUnauthorized();
      return;
    }

    if (!suRes.ok || !suRes.data) {
      setError(suRes.error || 'Failed to load Super Users.');
    } else {
      setSuperUsers(suRes.data.superUsers || []);
      setHistory(suRes.data.history || []);
      setMigrationRequired(Boolean(suRes.data.migrationRequired));
      setMigrationFile(suRes.data.migrationFile);
    }

    if (memRes.ok && memRes.data) {
      setCandidates(
        (memRes.data.members || []).filter(
          (m) => m.role !== 'admin' && m.role !== 'super_user' && m.accountStatus === 'active'
        )
      );
    }
    setLoading(false);
  }, [onUnauthorized]);

  useEffect(() => {
    loadSuperUsers();
  }, [loadSuperUsers]);

  const handlePromote = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    const res = await adminControlService.promoteSuperUser(promoteUserId.trim(), promoteReason.trim());
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Super User promotion failed.');
      return;
    }
    setPromoteOpen(false);
    setPromoteUserId('');
    setPromoteReason('');
    onFeedback('success', 'Member promoted to Super User.');
    loadSuperUsers();
  };

  const handleDowngrade = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!downgradeTarget) return;
    setSubmitting(true);
    const res = await adminControlService.downgradeSuperUser(
      downgradeTarget.id,
      downgradeReason.trim() || 'Super User role revoked by Administrator'
    );
    setSubmitting(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to downgrade Super User.');
      return;
    }
    setDowngradeTarget(null);
    setDowngradeReason('');
    onFeedback('success', 'Super User downgraded to standard Member.');
    loadSuperUsers();
  };

  return (
    <div className="space-y-5">
      {/* Strict Admin-Only Governance Notice */}
      <div className="p-4 rounded-lg bg-[#0D1526] border border-violet-700/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <Lock className="w-4 h-4 text-violet-400 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm font-semibold text-white">Super User Governance (Admin-Exclusive)</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Only verified Administrators may grant or revoke <span className="font-mono text-violet-300">super_user</span> privileges. Existing Admin accounts are protected, and self-escalation is rejected server-side.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setPromoteOpen(true)}
          className="inline-flex items-center gap-2 px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold cursor-pointer shrink-0"
        >
          <UserPlus className="w-4 h-4" />
          <span>Promote to Super User</span>
        </button>
      </div>

      {migrationRequired && (
        <div className="p-4 rounded-lg bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            Database migration required: <span className="font-mono">public.user_role</span> enum does not yet contain{' '}
            <span className="font-mono">'super_user'</span>. Apply{' '}
            <span className="font-mono">{migrationFile || '20261203000001_phase1_admin_governance_and_members.sql'}</span> in Supabase SQL Editor.
          </div>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-rose-950/40 border border-rose-800/70 text-rose-200 text-xs">
          {error}
        </div>
      )}

      {/* Active Super Users Table */}
      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/80 text-xs font-semibold text-white flex items-center gap-2">
          <Crown className="w-4 h-4 text-violet-400" />
          <span>Active Super Users ({superUsers.length})</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
                <th className="py-3 px-4">Account</th>
                <th className="py-3 px-4">Role</th>
                <th className="py-3 px-4">Standing</th>
                <th className="py-3 px-4 text-right">Governance Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && superUsers.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    Loading Super Users...
                  </td>
                </tr>
              ) : superUsers.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    No Super User accounts currently assigned.
                  </td>
                </tr>
              ) : (
                superUsers.map((su) => (
                  <tr key={su.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-white">{su.nickname}</div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {su.email ? `${su.email} · ` : ''}{su.id}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <span className="px-2 py-0.5 rounded border border-violet-600/60 bg-violet-950/70 font-mono text-[11px] text-violet-300 uppercase">
                        super_user
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] uppercase text-emerald-300">
                      {su.accountStatus}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setDowngradeReason('');
                          setDowngradeTarget(su);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-rose-950/60 hover:bg-rose-900/60 border border-rose-800/70 text-rose-200 font-semibold cursor-pointer"
                      >
                        <ArrowDownCircle className="w-3.5 h-3.5" />
                        <span>Downgrade to Member</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Immutable Role Change History */}
      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/80 text-xs font-semibold text-white">
          Immutable Super User Role Change History ({history.length})
        </div>
        {history.length === 0 ? (
          <div className="p-6 text-xs text-slate-500 text-center">
            No Super User promotion or downgrade events recorded yet.
          </div>
        ) : (
          <div className="divide-y divide-slate-800/70">
            {history.map((h) => (
              <div key={h.id} className="px-4 py-3 flex items-center justify-between gap-3 text-xs">
                <div>
                  <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[10px] text-violet-300 mr-2">
                    {h.action}
                  </span>
                  <span className="text-slate-200 font-mono">{h.targetId}</span>
                  <span className="text-slate-500"> · by {h.actorNickname}</span>
                  {h.details?.reason && (
                    <span className="text-slate-400"> — {String(h.details.reason)}</span>
                  )}
                </div>
                <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                  {new Date(h.timestamp).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Promote Modal */}
      <Modal isOpen={promoteOpen} onClose={() => setPromoteOpen(false)} title="Promote Registered Member to Super User">
        <form onSubmit={handlePromote} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Registered Member UUID</label>
            {candidates.length > 0 && (
              <select
                value={promoteUserId}
                onChange={(e) => setPromoteUserId(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white mb-2"
              >
                <option value="">-- Select member --</option>
                {candidates.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.nickname} ({m.role}) — {m.id.slice(0, 8)}...
                  </option>
                ))}
              </select>
            )}
            <input
              type="text"
              required
              value={promoteUserId}
              onChange={(e) => setPromoteUserId(e.target.value)}
              placeholder="Paste member UUID..."
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Governance Reason (Required)</label>
            <textarea
              rows={3}
              required
              value={promoteReason}
              onChange={(e) => setPromoteReason(e.target.value)}
              placeholder="Document authorization reason for immutable audit log..."
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPromoteOpen(false)}
              className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              Confirm Promotion
            </button>
          </div>
        </form>
      </Modal>

      {/* Downgrade Modal */}
      <Modal
        isOpen={Boolean(downgradeTarget)}
        onClose={() => setDowngradeTarget(null)}
        title={downgradeTarget ? `Downgrade Super User · ${downgradeTarget.nickname}` : 'Downgrade Super User'}
      >
        {downgradeTarget && (
          <form onSubmit={handleDowngrade} className="space-y-4 text-xs">
            <p className="text-slate-300">
              Reverts <span className="font-mono text-white">{downgradeTarget.nickname}</span> from{' '}
              <span className="font-mono text-violet-300">super_user</span> to standard <span className="font-mono">user</span> role while preserving their account.
            </p>
            <div>
              <label className="block font-semibold text-slate-300 mb-1">Audit Reason (Required)</label>
              <textarea
                rows={3}
                required
                value={downgradeReason}
                onChange={(e) => setDowngradeReason(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDowngradeTarget(null)}
                className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                Confirm Downgrade
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};
