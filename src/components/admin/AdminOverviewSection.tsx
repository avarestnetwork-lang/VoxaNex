import React from 'react';
import {
  Users,
  ShieldCheck,
  Crown,
  Ban,
  Flag,
  Radio,
  AlertTriangle,
  ArrowRight,
  Database,
} from 'lucide-react';
import type { AdminOverviewResponse, AdminSectionId } from '../../types';

interface AdminOverviewSectionProps {
  overview: AdminOverviewResponse | null;
  loading: boolean;
  error: string | null;
  onNavigateSection: (section: AdminSectionId) => void;
}

function formatMetric(value: number | null | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toLocaleString();
  }
  return 'Unavailable';
}

export const AdminOverviewSection: React.FC<AdminOverviewSectionProps> = ({
  overview,
  loading,
  error,
  onNavigateSection,
}) => {
  const counts = overview?.counts;

  const cards: Array<{
    label: string;
    value: number | null | undefined;
    section: AdminSectionId;
    icon: React.ComponentType<{ className?: string }>;
    sub: string;
  }> = [
    {
      label: 'Registered Members',
      value: counts?.totalMembers,
      section: 'members',
      icon: Users,
      sub: counts ? `${formatMetric(counts.activeMembers)} active · ${formatMetric(counts.deactivatedMembers)} deactivated` : 'Supabase profiles',
    },
    {
      label: 'Active Moderators',
      value: counts?.activeModerators,
      section: 'moderators',
      icon: ShieldCheck,
      sub: 'Assigned staff & room moderators',
    },
    {
      label: 'Super Users',
      value: counts?.superUsersCount,
      section: 'super-users',
      icon: Crown,
      sub: 'Privileged registered accounts',
    },
    {
      label: 'Bans & Suspensions',
      value: counts?.suspendedOrBannedCount,
      section: 'bans',
      icon: Ban,
      sub: 'Active sanctions in enforcement table',
    },
    {
      label: 'Pending Reports',
      value: counts?.pendingReports,
      section: 'reports',
      icon: Flag,
      sub: counts ? `${formatMetric(counts.pendingAppeals)} pending appeals` : 'Trust & safety triage',
    },
    {
      label: 'Live Broadcasts',
      value: counts?.activeBroadcasts,
      section: 'broadcasts',
      icon: Radio,
      sub: 'Active WebRTC broadcast streams',
    },
  ];

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-4 rounded-lg bg-rose-950/40 border border-rose-800/70 text-rose-200 text-xs flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {overview && !overview.dbAvailable && (
        <div className="p-4 rounded-lg bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs flex items-start gap-2.5">
          <Database className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">Supabase Service Role Database Unconfigured or Unreachable</div>
            <div className="text-amber-300/80 mt-0.5">
              All database-backed counters honestly report <span className="font-mono">Unavailable</span> until backend database credentials are configured.
            </div>
          </div>
        </div>
      )}

      {/* KPI Matrix */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map((card) => {
          const Icon = card.icon;
          const isUnavailable = typeof card.value !== 'number';
          return (
            <button
              key={card.label}
              type="button"
              onClick={() => onNavigateSection(card.section)}
              className="text-left p-5 rounded-lg bg-[#0D1526] border border-slate-800/90 hover:border-violet-500/50 transition-colors cursor-pointer group"
            >
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-slate-400">{card.label}</span>
                <Icon className="w-4 h-4 text-cyan-400" />
              </div>
              <div
                className={`text-2xl font-mono font-bold tabular-nums ${
                  isUnavailable ? 'text-slate-500 text-base' : 'text-white'
                }`}
              >
                {loading && !overview ? 'Loading...' : formatMetric(card.value)}
              </div>
              <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                <span className="truncate">{card.sub}</span>
                <ArrowRight className="w-3.5 h-3.5 text-slate-600 group-hover:text-violet-400 shrink-0" />
              </div>
            </button>
          );
        })}
      </div>

      {/* Two-Column Activity & Module Availability */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Recent Immutable Admin & Moderation Activity</h2>
            <button
              type="button"
              onClick={() => onNavigateSection('audit-logs')}
              className="text-xs font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
            >
              View All Logs
            </button>
          </div>
          {!overview || overview.recentActivity.length === 0 ? (
            <div className="p-6 text-xs text-slate-500 text-center">
              {loading
                ? 'Loading recent activity...'
                : overview?.dbAvailable === false
                ? 'Activity feed unavailable without database connection.'
                : 'No audit log entries recorded yet.'}
            </div>
          ) : (
            <div className="divide-y divide-slate-800/70">
              {overview.recentActivity.map((item) => (
                <div key={item.id} className="px-5 py-3 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/80 font-mono text-[10px] text-violet-300">
                        {item.action}
                      </span>
                      <span className="text-slate-200 font-medium truncate">
                        {item.actorNickname || item.actorId}
                      </span>
                      <span className="text-slate-500">on</span>
                      <span className="font-mono text-slate-300 truncate">
                        {item.targetType}:{item.targetId}
                      </span>
                    </div>
                  </div>
                  <span className="text-[11px] font-mono text-slate-500 tabular-nums shrink-0">
                    {new Date(item.timestamp).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg bg-[#0D1526] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80">
            <h2 className="text-sm font-semibold text-white">Module Capability Matrix</h2>
          </div>
          <div className="p-4 space-y-2.5 text-xs">
            {(overview?.unavailableModules || [
              { id: 'dating', label: 'Dating Management', reason: 'Backend module not configured' },
              { id: 'shop', label: 'Shop & Orders', reason: 'Commerce API not configured' },
              { id: 'blog-forum', label: 'Blog & Forum', reason: 'CMS table unavailable on Edge Worker' },
              { id: 'ads', label: 'Ads & Monetization', reason: 'Ad inventory table unavailable' },
            ]).map((mod) => (
              <div
                key={mod.id}
                className="p-3 rounded bg-[#080D18] border border-slate-800/80 flex items-start justify-between gap-2"
              >
                <div>
                  <div className="font-medium text-slate-200">{mod.label}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{mod.reason}</div>
                </div>
                <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[10px] text-slate-400 shrink-0">
                  UNAVAILABLE
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
