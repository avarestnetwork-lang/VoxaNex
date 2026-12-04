import React, { useState } from 'react';
import {
  Activity,
  Ban,
  Crown,
  FileText,
  Flag,
  Heart,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquareText,
  Radio,
  RefreshCw,
  Settings,
  Shield,
  ShieldCheck,
  ShoppingBag,
  Users,
  Video,
  X,
  AlertTriangle,
  Megaphone,
} from 'lucide-react';
import type { AdminSectionId, AdminSessionUser } from '../../types';

export interface AdminNavItem {
  id: AdminSectionId;
  label: string;
  group: 'Governance' | 'Trust & Live' | 'Commerce & Content' | 'Platform';
  icon: React.ComponentType<{ className?: string }>;
  available?: boolean;
}

export const ADMIN_NAV_ITEMS: AdminNavItem[] = [
  { id: 'overview', label: 'Overview', group: 'Governance', icon: LayoutDashboard, available: true },
  { id: 'members', label: 'Members', group: 'Governance', icon: Users, available: true },
  { id: 'moderators', label: 'Moderators', group: 'Governance', icon: ShieldCheck, available: true },
  { id: 'super-users', label: 'Super Users', group: 'Governance', icon: Crown, available: true },
  { id: 'bans', label: 'Bans & Restrictions', group: 'Trust & Live', icon: Ban, available: true },
  { id: 'reports', label: 'Reports & Appeals', group: 'Trust & Live', icon: Flag, available: true },
  { id: 'broadcasts', label: 'Broadcast Management', group: 'Trust & Live', icon: Radio, available: true },
  { id: 'videos', label: 'Videos & VAST Ads', group: 'Trust & Live', icon: Video, available: true },
  { id: 'dating', label: 'Dating Management', group: 'Commerce & Content', icon: Heart, available: false },
  { id: 'shop', label: 'Shop & Orders', group: 'Commerce & Content', icon: ShoppingBag, available: false },
  { id: 'blog-forum', label: 'Blog & Forum', group: 'Commerce & Content', icon: MessageSquareText, available: false },
  { id: 'ads', label: 'Ads & Monetization', group: 'Commerce & Content', icon: Megaphone, available: false },
  { id: 'settings', label: 'Platform Settings', group: 'Platform', icon: Settings, available: true },
  { id: 'health', label: 'System Health', group: 'Platform', icon: Activity, available: true },
  { id: 'audit-logs', label: 'Audit Logs', group: 'Platform', icon: FileText, available: true },
];

interface AdminLayoutProps {
  activeSection: AdminSectionId;
  onSelectSection: (section: AdminSectionId) => void;
  adminUser: AdminSessionUser;
  onLogout: () => Promise<void>;
  loggingOut: boolean;
  logoutError: string | null;
  onRefresh?: () => void;
  refreshing?: boolean;
  feedbackBanner?: { type: 'success' | 'error'; message: string } | null;
  onDismissFeedback?: () => void;
  children: React.ReactNode;
}

export const AdminLayout: React.FC<AdminLayoutProps> = ({
  activeSection,
  onSelectSection,
  adminUser,
  onLogout,
  loggingOut,
  logoutError,
  onRefresh,
  refreshing,
  feedbackBanner,
  onDismissFeedback,
  children,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const activeNav = ADMIN_NAV_ITEMS.find((item) => item.id === activeSection) || ADMIN_NAV_ITEMS[0];
  const groups: Array<AdminNavItem['group']> = ['Governance', 'Trust & Live', 'Commerce & Content', 'Platform'];

  const formattedExpiry = (() => {
    if (!adminUser.expiresAt) return null;
    const d = new Date(adminUser.expiresAt);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  })();

  const handleNavClick = (id: AdminSectionId) => {
    setMobileMenuOpen(false);
    onSelectSection(id);
  };

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full">
      <div className="px-4 py-4 border-b border-slate-800/80 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded bg-violet-600/20 border border-violet-500/40 flex items-center justify-center text-violet-300">
            <Shield className="w-4 h-4" />
          </div>
          <div>
            <div className="text-sm font-bold text-white tracking-tight">ChatLustora</div>
            <div className="text-[10px] font-mono text-cyan-400 uppercase tracking-wider">Admin Control Center</div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1.5 rounded text-slate-400 hover:text-white hover:bg-slate-800"
          aria-label="Close navigation menu"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5" aria-label="Admin sections">
        {groups.map((group) => {
          const items = ADMIN_NAV_ITEMS.filter((i) => i.group === group);
          return (
            <div key={group} className="space-y-1">
              <div className="px-2.5 text-[10px] font-mono font-semibold uppercase tracking-wider text-slate-500">
                {group}
              </div>
              {items.map((item) => {
                const Icon = item.icon;
                const isActive = item.id === activeSection;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavClick(item.id)}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded text-xs font-medium transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-violet-600/20 text-white border border-violet-500/40'
                        : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50 border border-transparent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-violet-300' : 'text-slate-500'}`} />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.available === false && (
                      <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-slate-500 shrink-0">
                        N/A
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      <div className="p-3 border-t border-slate-800/80 text-[11px] font-mono text-slate-500 space-y-1">
        <div className="flex items-center justify-between">
          <span>Session</span>
          <span className="text-emerald-400 uppercase">{adminUser.sessionStatus || 'active'}</span>
        </div>
        {formattedExpiry && (
          <div className="flex items-center justify-between">
            <span>Expires</span>
            <span className="text-slate-300 tabular-nums">{formattedExpiry}</span>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-[#080D18] text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 bg-[#0B1120] border-r border-slate-800/80">
        <div className="sticky top-0 h-screen">{renderSidebarContent()}</div>
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-[#0B1120] border-r border-slate-800 h-full">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Persistent Admin Header */}
        <header className="sticky top-0 z-30 bg-[#0B1120]/95 backdrop-blur border-b border-slate-800/80 px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 rounded border border-slate-800 bg-[#0D1526] text-slate-300 hover:text-white cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
                <span>Admin</span>
                <span>/</span>
                <span className="text-cyan-400 truncate">{activeNav.label}</span>
              </div>
              <h1 className="text-sm sm:text-base font-bold text-white truncate">
                {activeNav.label}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#0D1526] border border-slate-700/80 hover:border-slate-600 text-xs font-medium text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-cyan-400' : 'text-slate-400'}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            )}

            <div className="hidden md:flex items-center gap-2 px-2.5 py-1.5 rounded bg-[#0D1526] border border-slate-800 text-xs">
              <span className="font-mono font-semibold text-white">{adminUser.username}</span>
              <span className="px-1.5 py-0.5 rounded bg-violet-950/70 border border-violet-700/50 text-violet-300 font-mono text-[10px] uppercase">
                {adminUser.role}
              </span>
            </div>

            <button
              type="button"
              onClick={onLogout}
              disabled={loggingOut}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-rose-950/60 hover:bg-rose-900/70 border border-rose-800/70 text-rose-200 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{loggingOut ? 'Signing Out...' : 'Logout'}</span>
            </button>
          </div>
        </header>

        {/* Logout or Action Feedback Banners */}
        {(logoutError || feedbackBanner) && (
          <div className="px-4 sm:px-6 pt-4 space-y-2">
            {logoutError && (
              <div className="p-3 rounded bg-rose-950/50 border border-rose-800/70 text-rose-200 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>{logoutError}</span>
              </div>
            )}
            {feedbackBanner && (
              <div
                className={`p-3 rounded text-xs flex items-center justify-between gap-2 border ${
                  feedbackBanner.type === 'error'
                    ? 'bg-rose-950/50 border-rose-800/70 text-rose-200'
                    : 'bg-emerald-950/40 border-emerald-800/70 text-emerald-200'
                }`}
              >
                <span>{feedbackBanner.message}</span>
                {onDismissFeedback && (
                  <button
                    type="button"
                    onClick={onDismissFeedback}
                    className="text-slate-400 hover:text-white cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Section Content */}
        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
};
