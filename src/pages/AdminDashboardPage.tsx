import React, { useState, useEffect, useCallback } from 'react';
import { useRouter } from '../context/RouterContext';
import { useAdminSession } from '../components/auth/AdminRouteGuard';
import { adminControlService } from '../services/adminControlService';
import { AdminLayout } from '../components/admin/AdminLayout';
import { AdminOverviewSection } from '../components/admin/AdminOverviewSection';
import { AdminMembersSection } from '../components/admin/AdminMembersSection';
import { AdminModeratorsSection } from '../components/admin/AdminModeratorsSection';
import { AdminSuperUsersSection } from '../components/admin/AdminSuperUsersSection';
import { AdminVideosSection } from '../components/admin/AdminVideosSection';
import {
  AdminAuditLogsSection,
  AdminBansSection,
  AdminBroadcastsSection,
  AdminHealthSection,
  AdminReportsSection,
  AdminSettingsSection,
  UnavailableModuleView,
} from '../components/admin/AdminGovernanceSections';
import type { AdminOverviewResponse, AdminSectionId } from '../types';

const ROUTE_TO_SECTION: Record<string, AdminSectionId> = {
  '/admin': 'overview',
  '/admin/dashboard': 'overview',
  '/admin/overview': 'overview',
  '/admin/members': 'members',
  '/admin/moderators': 'moderators',
  '/admin/super-users': 'super-users',
  '/admin/bans': 'bans',
  '/admin/reports': 'reports',
  '/admin/broadcasts': 'broadcasts',
  '/admin/videos': 'videos',
  '/admin/dating': 'dating',
  '/admin/shop': 'shop',
  '/admin/blog-forum': 'blog-forum',
  '/admin/ads': 'ads',
  '/admin/settings': 'settings',
  '/admin/health': 'health',
  '/admin/audit-logs': 'audit-logs',
};

export const AdminDashboardPage: React.FC = () => {
  const { currentRoute, navigate } = useRouter();
  const { adminUser } = useAdminSession();

  const activeSection: AdminSectionId = ROUTE_TO_SECTION[currentRoute] || 'overview';

  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleUnauthorized = useCallback(() => {
    navigate('/admin/login');
  }, [navigate]);

  const showFeedback = useCallback((type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    setTimeout(() => {
      setFeedback((prev) => (prev?.message === message ? null : prev));
    }, 4500);
  }, []);

  const loadOverview = useCallback(async () => {
    setOverviewLoading(true);
    setOverviewError(null);
    const res = await adminControlService.getOverview();
    if (res.unauthorized) {
      handleUnauthorized();
      return;
    }
    if (!res.ok || !res.data) {
      setOverviewError(res.error || 'Unable to load overview metrics.');
    } else {
      setOverview(res.data);
    }
    setOverviewLoading(false);
  }, [handleUnauthorized]);

  useEffect(() => {
    if (activeSection === 'overview') {
      loadOverview();
    }
  }, [activeSection, refreshTick, loadOverview]);

  const handleSelectSection = (section: AdminSectionId) => {
    setLogoutError(null);
    navigate(`/admin/${section}`);
  };

  const handleRefresh = () => {
    setRefreshTick((t) => t + 1);
    if (activeSection === 'overview') {
      loadOverview();
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(null);
    const res = await adminControlService.logout();
    setLoggingOut(false);
    if (!res.ok) {
      setLogoutError(res.error || 'Logout failed. Please retry.');
      return;
    }
    navigate('/admin/login');
  };

  const renderSection = () => {
    switch (activeSection) {
      case 'overview':
        return (
          <AdminOverviewSection
            overview={overview}
            loading={overviewLoading}
            error={overviewError}
            onNavigateSection={handleSelectSection}
          />
        );
      case 'members':
        return (
          <AdminMembersSection
            key={`members-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'moderators':
        return (
          <AdminModeratorsSection
            key={`mods-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'super-users':
        return (
          <div className="p-8 rounded-lg bg-[#0D1526] border border-rose-900/50 text-center space-y-3">
            <h2 className="text-sm font-bold text-rose-400">Super User Governance Restricted</h2>
            <p className="text-xs text-slate-400">
              Super User creation, promotion, and governance controls are strictly reserved for verified Super User platform authority. Standard Administrator sessions cannot access this console.
            </p>
          </div>
        );
      case 'bans':
        return (
          <AdminBansSection
            key={`bans-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'reports':
        return (
          <AdminReportsSection
            key={`reports-${refreshTick}`}
            onFeedback={showFeedback}
          />
        );
      case 'broadcasts':
        return (
          <AdminBroadcastsSection
            key={`broadcasts-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'videos':
        return (
          <AdminVideosSection
            key={`videos-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'dating':
        return (
          <UnavailableModuleView
            title="Dating Management"
            description="No synthetic dating profiles or match counts are displayed here."
            technicalReason="Unavailable: No persistent dating database schema or Admin API exists on Cloudflare Workers."
          />
        );
      case 'shop':
        return (
          <UnavailableModuleView
            title="Shop & Orders"
            description="No placeholder orders, SKUs, or simulated revenue metrics are shown."
            technicalReason="Unavailable: No persistent commerce/order backend table or payment settlement API is connected."
          />
        );
      case 'blog-forum':
        return (
          <UnavailableModuleView
            title="Blog & Forum Management"
            description="Public CMS editorial and forum moderation endpoints are not provisioned in the Edge Worker database schema."
            technicalReason="Unavailable: No persistent Blog/Forum CMS Supabase tables are connected on production Workers."
          />
        );
      case 'ads':
        return (
          <UnavailableModuleView
            title="Ads & Monetization"
            description="Ad slots remain managed through client consent and static configuration; no fabricated revenue or click-through numbers are shown."
            technicalReason="Unavailable: No server-side ad inventory or impression telemetry database table exists."
          />
        );
      case 'settings':
        return (
          <AdminSettingsSection
            key={`settings-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'health':
        return (
          <AdminHealthSection
            key={`health-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
          />
        );
      case 'audit-logs':
        return (
          <AdminAuditLogsSection
            key={`audit-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
          />
        );
    }
  };

  return (
    <AdminLayout
      activeSection={activeSection}
      onSelectSection={handleSelectSection}
      adminUser={adminUser || { username: 'Admin', role: 'admin' }}
      onLogout={handleLogout}
      loggingOut={loggingOut}
      logoutError={logoutError}
      onRefresh={handleRefresh}
      refreshing={overviewLoading}
      feedbackBanner={feedback}
      onDismissFeedback={() => setFeedback(null)}
    >
      {renderSection()}
    </AdminLayout>
  );
};
