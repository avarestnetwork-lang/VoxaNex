import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  Check,
  Database,
  FileText,
  Flag,
  Lock,
  Radio,
  Scale,
  Server,
  Shield,
  Sliders,
  StopCircle,
  X,
} from 'lucide-react';
import { safetyService } from '../../services/safetyService';
import { adminControlService } from '../../services/adminControlService';
import { Modal } from '../ui/Modal';
import type {
  AdminAuditEntry,
  AdminBroadcastItem,
  AdminHealthResponse,
  AdminPlatformSettings,
  ModerationAppeal,
  SafetyReport,
  UserRestrictionRecord,
} from '../../types';

/* -------------------------------------------------------------------------- */
/* 1. BANS & RESTRICTIONS SECTION                                              */
/* -------------------------------------------------------------------------- */
export const AdminBansSection: React.FC<{
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', msg: string) => void;
}> = ({ onFeedback }) => {
  const [restrictions, setRestrictions] = useState<UserRestrictionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [userId, setUserId] = useState('');
  const [type, setType] = useState<UserRestrictionRecord['type']>('suspended_7d');
  const [reason, setReason] = useState('');

  const loadRestrictions = useCallback(async () => {
    setLoading(true);
    const list = await safetyService.fetchAdminRestrictions('admin');
    setRestrictions(list || []);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadRestrictions();
  }, [loadRestrictions]);

  const handleImpose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId.trim() || !reason.trim()) return;
    const res = await safetyService.imposeRestriction({
      userId: userId.trim(),
      userNickname: userId.trim(),
      type,
      reason: reason.trim(),
      role: 'admin',
    });
    if (!res.success) {
      onFeedback('error', res.error || 'Failed to impose sanction.');
      return;
    }
    setModalOpen(false);
    setUserId('');
    setReason('');
    onFeedback('success', 'Sanction recorded in enforcement table.');
    loadRestrictions();
  };

  const handleLift = async (targetUserId: string) => {
    const ok = await safetyService.liftRestriction(targetUserId, 'Lifted via Admin Control Center', 'admin');
    if (ok) {
      onFeedback('success', `Lifted active restriction for ${targetUserId}.`);
      loadRestrictions();
    } else {
      onFeedback('error', 'Failed to lift restriction.');
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Bans, Suspensions & Scope Restrictions</h2>
          <p className="text-slate-400 mt-0.5">Active and historical account sanctions enforced across rooms, DMs, calls, and matching.</p>
        </div>
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer shrink-0"
        >
          <Ban className="w-3.5 h-3.5" />
          <span>Impose Sanction</span>
        </button>
      </div>

      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
                <th className="py-3 px-4">Target User</th>
                <th className="py-3 px-4">Type & Scope</th>
                <th className="py-3 px-4">Reason</th>
                <th className="py-3 px-4">Status / Expiry</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && restrictions.length === 0 ? (
                <tr><td colSpan={5} className="py-8 text-center text-slate-500">Loading sanctions...</td></tr>
              ) : restrictions.length === 0 ? (
                <tr><td colSpan={5} className="py-8 text-center text-slate-500">No active or recorded restrictions found.</td></tr>
              ) : (
                restrictions.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4 font-mono text-white">{r.userNickname || r.userId}</td>
                    <td className="py-3 px-4">
                      <span className="px-2 py-0.5 rounded border border-rose-800/60 bg-rose-950/60 font-mono text-[11px] text-rose-300">
                        {r.type}
                      </span>
                      <span className="ml-2 font-mono text-slate-500">{r.scope || 'all'}</span>
                    </td>
                    <td className="py-3 px-4 text-slate-300 max-w-md">{r.reason}</td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-400">
                      {r.active ? (r.expiresAt ? `Active until ${new Date(r.expiresAt).toLocaleString()}` : 'Active (Permanent)') : 'Lifted / Expired'}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {r.active && (
                        <button
                          type="button"
                          onClick={() => handleLift(r.userId)}
                          className="px-3 py-1 rounded bg-emerald-950/60 border border-emerald-700/60 text-emerald-300 hover:bg-emerald-900/60 cursor-pointer"
                        >
                          Lift Sanction
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal isOpen={modalOpen} onClose={() => setModalOpen(false)} title="Impose Restriction or Ban">
        <form onSubmit={handleImpose} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold text-slate-300 mb-1">User / Guest ID</label>
            <input
              type="text"
              required
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              placeholder="UUID or gst_ identifier"
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Sanction Level</label>
            <select
              value={type}
              onChange={(e) => setType(e.target.value as any)}
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            >
              <option value="warning">Formal Warning</option>
              <option value="muted">Mute (1h)</option>
              <option value="suspended_24h">Suspend (24h)</option>
              <option value="suspended_7d">Suspend (7 Days)</option>
              <option value="suspended_30d">Suspend (30 Days)</option>
              <option value="banned_permanent">Permanent Ban</option>
            </select>
          </div>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Reason</label>
            <textarea
              rows={3}
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setModalOpen(false)} className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer">
              Apply Sanction
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 2. REPORTS & APPEALS SECTION                                               */
/* -------------------------------------------------------------------------- */
export const AdminReportsSection: React.FC<{
  onFeedback: (type: 'success' | 'error', msg: string) => void;
}> = ({ onFeedback }) => {
  const [reports, setReports] = useState<SafetyReport[]>([]);
  const [appeals, setAppeals] = useState<ModerationAppeal[]>([]);
  const [loading, setLoading] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    const [reps, apps] = await Promise.all([
      safetyService.fetchAdminReports('admin'),
      safetyService.fetchAdminAppeals('admin'),
    ]);
    setReports(reps || []);
    setAppeals(apps || []);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleReportUpdate = async (
    id: string,
    status: SafetyReport['status'],
    actionTaken?: SafetyReport['actionTaken']
  ) => {
    const ok = await safetyService.updateAdminReportStatus(id, status, actionTaken, 'Reviewed by Admin', 'admin');
    if (ok) {
      onFeedback('success', `Report ${id} marked ${status}.`);
      loadData();
    } else {
      onFeedback('error', 'Failed to update report.');
    }
  };

  const handleAppealReview = async (id: string, status: 'accepted' | 'rejected') => {
    const ok = await safetyService.reviewAppeal(id, status, 'Admin review decision', 'admin');
    if (ok) {
      onFeedback('success', `Appeal ${id} ${status}.`);
      loadData();
    } else {
      onFeedback('error', 'Failed to review appeal.');
    }
  };

  return (
    <div className="space-y-6 text-xs">
      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-white">
            <Flag className="w-4 h-4 text-amber-400" />
            <span>Safety Reports Queue ({reports.length})</span>
          </div>
        </div>
        {loading && reports.length === 0 ? (
          <div className="p-6 text-center text-slate-500">Loading reports...</div>
        ) : reports.length === 0 ? (
          <div className="p-6 text-center text-slate-500">No safety reports in queue.</div>
        ) : (
          <div className="divide-y divide-slate-800/70">
            {reports.map((rep) => (
              <div key={rep.id} className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2 py-0.5 rounded border border-amber-700/60 bg-amber-950/50 font-mono text-[11px] text-amber-300 uppercase">
                      {rep.status}
                    </span>
                    <span className="font-semibold text-white">Target: {rep.targetId}</span>
                    <span className="text-slate-500">Category: {rep.category}</span>
                  </div>
                  <p className="text-slate-300">{rep.reasonText}</p>
                  <div className="font-mono text-[11px] text-slate-500">
                    Reporter: {rep.reporterNickname || rep.reporterId || 'Anonymous'} · {new Date(rep.timestamp).toLocaleString()}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleReportUpdate(rep.id, 'resolved', 'warned')}
                    className="px-3 py-1.5 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer"
                  >
                    Resolve
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReportUpdate(rep.id, 'dismissed', 'none')}
                    className="px-3 py-1.5 rounded bg-slate-900 border border-slate-700 text-slate-300 hover:text-white cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/80 flex items-center gap-2 font-semibold text-white">
          <Scale className="w-4 h-4 text-cyan-400" />
          <span>Moderation Appeals ({appeals.length})</span>
        </div>
        {appeals.length === 0 ? (
          <div className="p-6 text-center text-slate-500">No pending or historical appeals.</div>
        ) : (
          <div className="divide-y divide-slate-800/70">
            {appeals.map((ap) => (
              <div key={ap.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="font-semibold text-white">
                    {ap.userNickname || ap.userId}{' '}
                    <span className="ml-2 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[10px] uppercase text-cyan-300">
                      {ap.status}
                    </span>
                  </div>
                  <p className="text-slate-300">{ap.statement}</p>
                </div>
                {ap.status === 'pending' && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleAppealReview(ap.id, 'accepted')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" /> Accept
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAppealReview(ap.id, 'rejected')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-rose-950/70 border border-rose-800 text-rose-200 font-semibold cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" /> Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 3. BROADCAST MANAGEMENT SECTION                                            */
/* -------------------------------------------------------------------------- */
export const AdminBroadcastsSection: React.FC<{
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', msg: string) => void;
}> = ({ onUnauthorized, onFeedback }) => {
  const [broadcasts, setBroadcasts] = useState<AdminBroadcastItem[]>([]);
  const [activeOnly, setActiveOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [endingTarget, setEndingTarget] = useState<AdminBroadcastItem | null>(null);
  const [endReason, setEndReason] = useState('Terminated by Administrator');

  const loadBroadcasts = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await adminControlService.listBroadcasts(activeOnly);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok || !res.data) {
      setError(res.error || 'Failed to load broadcasts.');
      setBroadcasts([]);
    } else {
      setBroadcasts(res.data.broadcasts || []);
    }
    setLoading(false);
  }, [activeOnly, onUnauthorized]);

  useEffect(() => {
    loadBroadcasts();
  }, [loadBroadcasts]);

  const handleEndBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!endingTarget) return;
    const res = await adminControlService.endBroadcast(endingTarget.id, endReason.trim() || 'ended_by_admin');
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (!res.ok) {
      onFeedback('error', res.error || 'Failed to end broadcast.');
      return;
    }
    setEndingTarget(null);
    onFeedback('success', `Force-ended broadcast ${endingTarget.id} in room ${endingTarget.roomId}.`);
    loadBroadcasts();
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Radio className="w-4 h-4 text-cyan-400" />
          <div>
            <h2 className="text-sm font-semibold text-white">Live & Recent Room Broadcasts</h2>
            <p className="text-slate-400">Monitor durable WebRTC broadcast sessions and terminate policy-violating streams.</p>
          </div>
        </div>
        <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
          />
          <span>Active only</span>
        </label>
      </div>

      {error && <div className="p-3 rounded bg-rose-950/50 border border-rose-800/70 text-rose-200">{error}</div>}

      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
              <th className="py-3 px-4">Broadcaster</th>
              <th className="py-3 px-4">Room</th>
              <th className="py-3 px-4">Status</th>
              <th className="py-3 px-4">Viewers</th>
              <th className="py-3 px-4">Started</th>
              <th className="py-3 px-4 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {loading && broadcasts.length === 0 ? (
              <tr><td colSpan={6} className="py-8 text-center text-slate-500">Loading broadcasts...</td></tr>
            ) : broadcasts.length === 0 ? (
              <tr><td colSpan={6} className="py-8 text-center text-slate-500">No broadcasts found matching filter.</td></tr>
            ) : (
              broadcasts.map((b) => {
                const isLive = b.status === 'live' || b.status === 'connecting' || b.status === 'reconnecting';
                return (
                  <tr key={b.id} className="hover:bg-slate-800/30">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-white">{b.broadcasterNickname}</div>
                      <div className="font-mono text-[11px] text-slate-500">{b.broadcasterId}</div>
                    </td>
                    <td className="py-3 px-4 font-mono text-cyan-300">{b.roomId}</td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded border font-mono text-[11px] uppercase ${
                          isLive
                            ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                            : 'bg-slate-900 border-slate-700 text-slate-400'
                        }`}
                      >
                        {b.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                      {typeof b.viewerCount === 'number' ? b.viewerCount : 'Unavailable'}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-400 tabular-nums">
                      {new Date(b.startedAt).toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {isLive && (
                        <button
                          type="button"
                          onClick={() => setEndingTarget(b)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-rose-950/70 hover:bg-rose-900/70 border border-rose-800 text-rose-200 font-semibold cursor-pointer"
                        >
                          <StopCircle className="w-3.5 h-3.5" /> Force End
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <Modal
        isOpen={Boolean(endingTarget)}
        onClose={() => setEndingTarget(null)}
        title={endingTarget ? `Force End Broadcast · ${endingTarget.broadcasterNickname}` : 'End Broadcast'}
      >
        <form onSubmit={handleEndBroadcast} className="space-y-4 text-xs">
          <p className="text-slate-300">Terminates the broadcast session in Postgres, disconnects viewers, and notifies room participants.</p>
          <div>
            <label className="block font-semibold text-slate-300 mb-1">Reason</label>
            <input
              type="text"
              required
              value={endReason}
              onChange={(e) => setEndReason(e.target.value)}
              className="w-full px-3 py-2 rounded bg-[#080D18] border border-slate-700 text-white"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setEndingTarget(null)} className="px-4 py-2 rounded border border-slate-700 text-slate-300 cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer">
              Terminate Broadcast
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 4. PLATFORM SETTINGS SECTION                                               */
/* -------------------------------------------------------------------------- */
export const AdminSettingsSection: React.FC<{
  onUnauthorized: () => void;
  onFeedback: (type: 'success' | 'error', msg: string) => void;
}> = ({ onUnauthorized, onFeedback }) => {
  const [settings, setSettings] = useState<AdminPlatformSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    const res = await adminControlService.getSettings();
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (res.ok && res.data?.settings) {
      setSettings(res.data.settings);
    }
    setLoading(false);
  }, [onUnauthorized]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSave = async () => {
    if (!settings) return;
    setSaving(true);
    const res = await adminControlService.updateSettings(settings);
    setSaving(false);
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (res.ok && res.data?.settings) {
      setSettings(res.data.settings);
      onFeedback('success', 'Platform settings updated and recorded in audit log.');
    } else {
      onFeedback('error', res.error || 'Failed to save platform settings.');
    }
  };

  if (loading && !settings) {
    return <div className="p-6 text-xs text-slate-500">Loading platform settings...</div>;
  }

  if (!settings) {
    return <div className="p-6 text-xs text-slate-500">Platform settings unavailable.</div>;
  }

  return (
    <div className="space-y-5 text-xs">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Sliders className="w-4 h-4 text-violet-400" />
          <div>
            <h2 className="text-sm font-semibold text-white">Runtime Feature Flags & Content Policy</h2>
            <p className="text-slate-400">Changes update the active runtime configuration for this environment.</p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-4 py-2 rounded bg-violet-600 hover:bg-violet-500 text-white font-semibold cursor-pointer disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-5 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-3">
          <h3 className="font-semibold text-white">Feature Toggles</h3>
          {Object.entries(settings.featureFlags).map(([key, val]) => (
            <label key={key} className="flex items-center justify-between p-2.5 rounded bg-[#080D18] border border-slate-800 cursor-pointer">
              <span className="font-mono text-slate-300">{key}</span>
              <input
                type="checkbox"
                checked={Boolean(val)}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    featureFlags: { ...settings.featureFlags, [key]: e.target.checked },
                  })
                }
              />
            </label>
          ))}
        </div>

        <div className="p-5 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-3">
          <h3 className="font-semibold text-white">Safety & Compliance Policy</h3>
          {Object.entries(settings.contentPolicy).map(([key, val]) => (
            <label key={key} className="flex items-center justify-between p-2.5 rounded bg-[#080D18] border border-slate-800 cursor-pointer">
              <span className="font-mono text-slate-300">{key}</span>
              <input
                type="checkbox"
                checked={Boolean(val)}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    contentPolicy: { ...settings.contentPolicy, [key]: e.target.checked },
                  })
                }
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 5. SYSTEM HEALTH SECTION                                                   */
/* -------------------------------------------------------------------------- */
export const AdminHealthSection: React.FC<{ onUnauthorized: () => void }> = ({ onUnauthorized }) => {
  const [health, setHealth] = useState<AdminHealthResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const loadHealth = useCallback(async () => {
    setLoading(true);
    const res = await adminControlService.getHealth();
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (res.ok && res.data) {
      setHealth(res.data);
    }
    setLoading(false);
  }, [onUnauthorized]);

  useEffect(() => {
    loadHealth();
  }, [loadHealth]);

  if (loading && !health) {
    return <div className="p-6 text-xs text-slate-500">Probing backend services...</div>;
  }

  if (!health) {
    return <div className="p-6 text-xs text-rose-300">Unable to load real-time health telemetry.</div>;
  }

  const badgeClass = (ok: boolean) =>
    ok
      ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
      : 'bg-amber-950/60 border-amber-700/60 text-amber-300';

  return (
    <div className="space-y-5 text-xs">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Activity className="w-4 h-4 text-cyan-400" />
          <div>
            <div className="font-semibold text-white">Live Infrastructure Probes</div>
            <div className="text-slate-400 font-mono text-[11px]">Checked at {new Date(health.checkedAt).toLocaleString()}</div>
          </div>
        </div>
        <span className={`px-2.5 py-1 rounded border font-mono uppercase ${badgeClass(health.overallStatus === 'operational')}`}>
          {health.overallStatus}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white flex items-center gap-2"><Server className="w-4 h-4 text-violet-400" /> Edge Worker</span>
            <span className={`px-2 py-0.5 rounded border font-mono text-[10px] uppercase ${badgeClass(health.services.worker.ok)}`}>
              {health.services.worker.status}
            </span>
          </div>
          <div className="font-mono text-slate-400">Env: {health.services.worker.environment}</div>
        </div>

        <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white flex items-center gap-2"><Database className="w-4 h-4 text-cyan-400" /> Supabase PostgreSQL</span>
            <span className={`px-2 py-0.5 rounded border font-mono text-[10px] uppercase ${badgeClass(health.services.supabaseDb.ok)}`}>
              {health.services.supabaseDb.status}
            </span>
          </div>
          <div className="font-mono text-slate-400 tabular-nums">
            Latency: {health.services.supabaseDb.latencyMs !== null ? `${health.services.supabaseDb.latencyMs}ms` : 'Unavailable'}
          </div>
        </div>

        <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white flex items-center gap-2"><Shield className="w-4 h-4 text-emerald-400" /> Supabase Auth Admin</span>
            <span className={`px-2 py-0.5 rounded border font-mono text-[10px] uppercase ${badgeClass(health.services.supabaseAuthAdmin.ok)}`}>
              {health.services.supabaseAuthAdmin.status}
            </span>
          </div>
          <div className="font-mono text-slate-400 tabular-nums">
            Latency: {health.services.supabaseAuthAdmin.latencyMs !== null ? `${health.services.supabaseAuthAdmin.latencyMs}ms` : 'Unavailable'}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-5 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-2.5">
          <h3 className="font-semibold text-white">Runtime Bindings (Presence Only)</h3>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>Cloudflare R2 CHAT_MEDIA</span>
            <span className="text-cyan-300">{health.services.r2MediaStorage.status}</span>
          </div>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>Cloudflare Calls SFU</span>
            <span className="text-cyan-300">{health.services.realtimeSfu.status}</span>
          </div>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>Guest Session HMAC Secret</span>
            <span className="text-cyan-300">{health.services.guestSigningSecret.status}</span>
          </div>
        </div>

        <div className="p-5 rounded-lg bg-[#0D1526] border border-slate-800/90 space-y-2.5">
          <h3 className="font-semibold text-white">Phase 1 Governance Schema Status</h3>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>profiles.account_status</span>
            <span className={health.schemaChecks.profilesAccountStatusColumn ? 'text-emerald-400' : 'text-amber-400'}>
              {health.schemaChecks.profilesAccountStatusColumn ? 'READY' : 'MIGRATION PENDING'}
            </span>
          </div>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>public.moderator_assignments</span>
            <span className={health.schemaChecks.moderatorAssignmentsTable ? 'text-emerald-400' : 'text-amber-400'}>
              {health.schemaChecks.moderatorAssignmentsTable ? 'READY' : 'MIGRATION PENDING'}
            </span>
          </div>
          <div className="flex justify-between p-2 rounded bg-[#080D18] border border-slate-800 font-mono">
            <span>user_role &apos;super_user&apos;</span>
            <span className={health.schemaChecks.superUserRoleEnum ? 'text-emerald-400' : 'text-amber-400'}>
              {health.schemaChecks.superUserRoleEnum ? 'READY' : 'MIGRATION PENDING'}
            </span>
          </div>
          {health.schemaChecks.migrationRequired && (
            <div className="p-2.5 rounded bg-amber-950/40 border border-amber-800/60 text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>Run SQL migration file <span className="font-mono">{health.schemaChecks.migrationFile}</span> manually in Supabase.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 6. IMMUTABLE AUDIT LOGS SECTION                                            */
/* -------------------------------------------------------------------------- */
export const AdminAuditLogsSection: React.FC<{ onUnauthorized: () => void }> = ({ onUnauthorized }) => {
  const [logs, setLogs] = useState<AdminAuditEntry[]>([]);
  const [actionFilter, setActionFilter] = useState('all');
  const [actorFilter, setActorFilter] = useState('');
  const [loading, setLoading] = useState(false);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    const res = await adminControlService.queryAuditLogs({
      action: actionFilter,
      actor: actorFilter.trim() || undefined,
      limit: 120,
    });
    if (res.unauthorized) {
      onUnauthorized();
      return;
    }
    if (res.ok && res.data) {
      setLogs(res.data.auditLogs || []);
    }
    setLoading(false);
  }, [actionFilter, actorFilter, onUnauthorized]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  return (
    <div className="space-y-4 text-xs">
      <div className="p-4 rounded-lg bg-[#0D1526] border border-slate-800/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Lock className="w-4 h-4 text-emerald-400" />
          <div>
            <h2 className="text-sm font-semibold text-white">Immutable Audit Log Inspector (Read-Only)</h2>
            <p className="text-slate-400">Append-only governance trail. Edit and delete mutations are blocked server-side (HTTP 405).</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={actorFilter}
            onChange={(e) => setActorFilter(e.target.value)}
            placeholder="Filter by actor..."
            className="px-3 py-1.5 rounded bg-[#080D18] border border-slate-700 text-white"
          />
          <select
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="px-3 py-1.5 rounded bg-[#080D18] border border-slate-700 text-white"
          >
            <option value="all">All Actions</option>
            <option value="create_member">create_member</option>
            <option value="update_member_profile">update_member_profile</option>
            <option value="deactivate_member">deactivate_member</option>
            <option value="restore_member">restore_member</option>
            <option value="ban_member">ban_member</option>
            <option value="unban_member">unban_member</option>
            <option value="assign_moderator">assign_moderator</option>
            <option value="suspend_moderator">suspend_moderator</option>
            <option value="revoke_moderator">revoke_moderator</option>
            <option value="promote_super_user">promote_super_user</option>
            <option value="downgrade_super_user">downgrade_super_user</option>
            <option value="end_broadcast">end_broadcast</option>
            <option value="admin_logout">admin_logout</option>
          </select>
        </div>
      </div>

      <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#0B1120] text-[11px] font-mono uppercase text-slate-400">
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-4">Action</th>
                <th className="py-3 px-4">Actor</th>
                <th className="py-3 px-4">Target</th>
                <th className="py-3 px-4">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && logs.length === 0 ? (
                <tr><td colSpan={5} className="py-8 text-center text-slate-500">Loading audit logs...</td></tr>
              ) : logs.length === 0 ? (
                <tr><td colSpan={5} className="py-8 text-center text-slate-500">No immutable audit records matched.</td></tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                      {new Date(log.timestamp).toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4">
                      <span className="px-2 py-0.5 rounded border border-violet-700/50 bg-violet-950/60 font-mono text-[11px] text-violet-300">
                        {log.action}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-200">{log.actorNickname || log.actorId}</td>
                    <td className="py-2.5 px-4 font-mono text-cyan-300">{log.targetType}:{log.targetId}</td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 max-w-md truncate">
                      {log.details ? JSON.stringify(log.details) : '{}'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 7. HONEST UNAVAILABLE MODULE VIEW (DATING / SHOP / BLOG & FORUM / ADS)     */
/* -------------------------------------------------------------------------- */
export const UnavailableModuleView: React.FC<{
  title: string;
  description: string;
  technicalReason: string;
}> = ({ title, description, technicalReason }) => (
  <div className="p-8 rounded-lg bg-[#0D1526] border border-slate-800/90 max-w-2xl space-y-4">
    <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded bg-slate-900 border border-slate-700 text-slate-300 font-mono text-[11px]">
      <FileText className="w-3.5 h-3.5 text-slate-400" />
      <span>BACKEND MODULE UNAVAILABLE</span>
    </div>
    <h2 className="text-lg font-bold text-white">{title}</h2>
    <p className="text-xs text-slate-400 leading-relaxed">{description}</p>
    <div className="p-3.5 rounded bg-[#080D18] border border-slate-800 font-mono text-[11px] text-slate-400">
      Status: {technicalReason}
    </div>
  </div>
);
