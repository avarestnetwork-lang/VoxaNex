import React, { useState, useEffect, useCallback } from 'react';
import { useRouter } from '../context/RouterContext';
import { useSuperUserSession } from '../components/auth/SuperUserRouteGuard';
import { adminControlService } from '../services/adminControlService';
import { AdminLayout } from '../components/admin/AdminLayout';
import { AdminOverviewSection } from '../components/admin/AdminOverviewSection';
import { AdminMembersSection } from '../components/admin/AdminMembersSection';
import { AdminModeratorsSection } from '../components/admin/AdminModeratorsSection';
import { AdminSuperUsersSection } from '../components/admin/AdminSuperUsersSection';
import {
  AdminAuditLogsSection,
  AdminSettingsSection,
  AdminHealthSection,
} from '../components/admin/AdminGovernanceSections';
import type { AdminOverviewResponse, AdminSectionId } from '../types';

const SUPER_USER_ROUTE_TO_SECTION: Record<string, AdminSectionId> = {
  '/super-user': 'overview',
  '/super-user/dashboard': 'overview',
  '/super-user/overview': 'overview',
  '/super-user/members': 'members',
  '/super-user/moderators': 'moderators',
  '/super-user/super-users': 'super-users',
  '/super-user/audit-logs': 'audit-logs',
  '/super-user/settings': 'settings',
  '/super-user/health': 'health',
};

export const SuperUserDashboardPage: React.FC = () => {
  const { currentRoute, navigate } = useRouter();
  const { adminUser } = useSuperUserSession();

  const activeSection: AdminSectionId = SUPER_USER_ROUTE_TO_SECTION[currentRoute] || 'overview';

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
    navigate(`/super-user/${section}`);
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
            key={`su-members-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'moderators':
        return (
          <AdminModeratorsSection
            key={`su-mods-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'super-users':
        return (
          <AdminSuperUsersSection
            key={`su-su-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'audit-logs':
        return (
          <AdminAuditLogsSection
            key={`su-audit-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
          />
        );
      case 'settings':
        return (
          <AdminSettingsSection
            key={`su-settings-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
            onFeedback={showFeedback}
          />
        );
      case 'health':
        return (
          <AdminHealthSection
            key={`su-health-${refreshTick}`}
            onUnauthorized={handleUnauthorized}
          />
        );
      default:
        return (
          <div className="p-6 text-slate-400 text-xs">
            Super User module section not found.
          </div>
        );
    }
  };

  return (
    <AdminLayout
      activeSection={activeSection}
      onSelectSection={handleSelectSection}
      onRefresh={handleRefresh}
      onLogout={handleLogout}
      adminUser={{ username: adminUser?.username || 'SuperUser', role: 'super_user' }}
      loggingOut={loggingOut}
      logoutError={logoutError}
      feedbackBanner={feedback}
      onDismissFeedback={() => setFeedback(null)}
    >
      {renderSection()}
    </AdminLayout>
  );
};
