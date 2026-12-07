import React from 'react';
import { LanguageProvider } from './context/LanguageContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { CallProvider } from './context/CallContext';
import { RouterProvider, useRouter } from './context/RouterContext';
import { ThemeProvider } from './context/ThemeContext';
import { PrivateChatProvider } from './context/PrivateChatContext';
import { ConsentProvider } from './context/ConsentContext';
import { CookieConsent } from './components/ads/CookieConsent';
import { AdSenseScriptLoader } from './components/ads/AdSenseScriptLoader';
import { CentralizedAdCoordinator } from './components/ads/CentralizedAdCoordinator';
import { FloatingChatManager } from './components/chat/FloatingChatManager';
import { FriendRequestNotifications } from './components/chat/FriendRequestNotifications';
import { Navbar } from './components/layout/Navbar';
import { Footer } from './components/layout/Footer';
import { VideoPlatformFooter } from './components/video/VideoBrandLogo';
import { BackToTop } from './components/ui/BackToTop';

// Page Views
import { LandingPage } from './pages/LandingPage';
import { GuestEntryPage } from './pages/GuestEntryPage';
import { RoomDirectoryPage } from './pages/RoomDirectoryPage';
import { PublicChatPage } from './pages/PublicChatPage';
import { PrivateMessagingPage } from './pages/PrivateMessagingPage';
import { RandomMatchingPage } from './pages/RandomMatchingPage';
import { VoiceWebcamPage } from './pages/VoiceWebcamPage';
import { MemberDashboardPage } from './pages/MemberDashboardPage';
import { ProfileSettingsPage } from './pages/ProfileSettingsPage';
import { PasswordResetPage } from './pages/PasswordResetPage';
import { SafetyCenterPage } from './pages/SafetyCenterPage';
import { ForumPage } from './pages/ForumPage';
import { BlogPage } from './pages/BlogPage';
import { AdminDashboardPage } from './pages/AdminDashboardPage';
import { SuperUserDashboardPage } from './pages/SuperUserDashboardPage';
import { AdminLoginPage } from './pages/AdminLoginPage';
import { AdminRouteGuard } from './components/auth/AdminRouteGuard';
import { SuperUserRouteGuard } from './components/auth/SuperUserRouteGuard';
import { ModeratorLoginPage } from './pages/ModeratorLoginPage';
import { ModeratorDashboardPage } from './pages/ModeratorDashboardPage';
import { ModeratorRouteGuard } from './components/auth/ModeratorRouteGuard';
import { PrivacyPolicyPage } from './pages/PrivacyPolicyPage';
import { TermsOfServicePage } from './pages/TermsOfServicePage';
import { AboutPage } from './pages/AboutPage';
import { ContactPage } from './pages/ContactPage';
import { HelpPage } from './pages/HelpPage';
import { FaqPage } from './pages/FaqPage';
import { SitemapPage } from './pages/SitemapPage';
import { IndianChatLandingPage } from './pages/IndianChatLandingPage';
import { BanglaChatLandingPage } from './pages/BanglaChatLandingPage';
import { RoomLandingPage } from './pages/RoomLandingPage';
import { DatingLandingPage } from './pages/DatingLandingPage';
import { ShopPage } from './pages/ShopPage';
import { VideoGalleryPage } from './pages/VideoGalleryPage';
import { VideoWatchPage } from './pages/VideoWatchPage';
import { VideoCategoryPage } from './pages/VideoCategoryPage';
import { VideoSearchPage } from './pages/VideoSearchPage';
import { VideoUploadPage } from './pages/VideoUploadPage';
import { CreatorProfilePage } from './pages/CreatorProfilePage';

const AppRoutes: React.FC = () => {
  const { currentRoute, params } = useRouter();
  const { isLoading, hasActiveSession } = useAuth();

  const isAdminRoute = currentRoute === '/admin' || currentRoute.startsWith('/admin/');
  const isSuperUserRoute = currentRoute === '/super-user' || currentRoute.startsWith('/super-user/');
  const isVideoPlatformRoute = currentRoute === '/videos' || currentRoute.startsWith('/videos/');

  if (isLoading && !isAdminRoute && !isSuperUserRoute) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-slate-500 font-medium">Loading ChatLustora...</div>
      </div>
    );
  }

  const renderCurrentPage = () => {
    switch (currentRoute) {
      case '/':
        return <LandingPage />;
      case '/age-gate':
      case '/guest-entry':
      case '/register':
      case '/auth':
      case '/user/guest-entry':
      case '/user/register':
      case '/user/login':
        return <GuestEntryPage />;
      case '/user/reset-password':
        return <PasswordResetPage />;
      case '/dashboard':
      case '/user/dashboard':
      case '/profile':
        return <MemberDashboardPage />;
      case '/rooms':
        return <RoomDirectoryPage />;
      case '/chat/bangla':
        return hasActiveSession ? <PublicChatPage /> : <BanglaChatLandingPage />;
      case '/chat':
        return hasActiveSession ? (
          <PublicChatPage />
        ) : params.roomId ? (
          <RoomLandingPage roomSlug={params.roomId} />
        ) : (
          <BanglaChatLandingPage />
        );
      case '/messages':
        return <PrivateMessagingPage />;
      case '/random':
        return <RandomMatchingPage />;
      case '/av-chat':
      case '/chat/video':
        return <VoiceWebcamPage />;
      case '/safety':
        return <SafetyCenterPage />;
      case '/forum':
        return <ForumPage />;
      case '/blog':
        return <BlogPage />;
      case '/admin/login':
        return <AdminLoginPage />;
      case '/admin':
      case '/admin/dashboard':
      case '/admin/overview':
      case '/admin/members':
      case '/admin/moderators':
      case '/admin/bans':
      case '/admin/reports':
      case '/admin/broadcasts':
      case '/admin/videos':
      case '/admin/dating':
      case '/admin/shop':
      case '/admin/blog-forum':
      case '/admin/ads':
      case '/admin/settings':
      case '/admin/health':
      case '/admin/audit-logs':
        return (
          <AdminRouteGuard>
            <AdminDashboardPage />
          </AdminRouteGuard>
        );
      case '/super-user':
      case '/super-user/dashboard':
      case '/super-user/overview':
      case '/super-user/members':
      case '/super-user/moderators':
      case '/super-user/super-users':
      case '/super-user/audit-logs':
      case '/super-user/settings':
      case '/super-user/health':
        return (
          <SuperUserRouteGuard>
            <SuperUserDashboardPage />
          </SuperUserRouteGuard>
        );
      case '/moderator/login':
        return <ModeratorLoginPage />;
      case '/moderator':
      case '/moderator/dashboard':
        return (
          <ModeratorRouteGuard>
            <ModeratorDashboardPage />
          </ModeratorRouteGuard>
        );
      case '/privacy':
        return <PrivacyPolicyPage />;
      case '/terms':
        return <TermsOfServicePage />;
      case '/about':
        return <AboutPage />;
      case '/contact':
        return <ContactPage />;
      case '/help':
        return <HelpPage />;
      case '/faq':
        return <FaqPage />;
      case '/sitemap':
        return <SitemapPage />;
      case '/chat/indian':
        return <IndianChatLandingPage />;
      case '/dating':
        return <DatingLandingPage />;
      case '/shop':
        return <ShopPage />;
      case '/videos':
        return <VideoGalleryPage />;
      case '/videos/watch':
        return <VideoWatchPage />;
      case '/videos/category':
        return <VideoCategoryPage />;
      case '/videos/search':
        return <VideoSearchPage />;
      case '/videos/upload':
        return <VideoUploadPage />;
      case '/videos/creator':
        return <CreatorProfilePage />;
      default:
        return <LandingPage />;
    }
  };

  if (isAdminRoute || isSuperUserRoute) {
    return (
      <div className="min-h-screen bg-[#080D18] text-slate-100 antialiased overflow-x-clip max-w-full">
        {renderCurrentPage()}
      </div>
    );
  }

  if (isVideoPlatformRoute) {
    return (
      <div className="min-h-screen flex flex-col bg-[#090A0D] text-[#F3F4F6] antialiased overflow-x-clip max-w-full">
        <main className="flex-1 w-full">{renderCurrentPage()}</main>
        <VideoPlatformFooter />
        <BackToTop />
        <CookieConsent />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors overflow-x-clip max-w-full">
      {/* Top Brand Accent Line */}
      <div className="h-[2px] w-full bg-gradient-to-r from-orange-500 via-amber-500 to-orange-600" />
      <Navbar />
      <main className="flex-1 w-full">{renderCurrentPage()}</main>
      <Footer />
      <BackToTop />
      <CookieConsent />
    </div>
  );
};

const PublicWidgets: React.FC = () => {
  const { currentRoute } = useRouter();
  if (
    currentRoute === '/admin' ||
    currentRoute.startsWith('/admin/') ||
    currentRoute === '/super-user' ||
    currentRoute.startsWith('/super-user/')
  ) {
    return null;
  }
  return (
    <>
      <FloatingChatManager />
      <FriendRequestNotifications />
      <CentralizedAdCoordinator />
      <AdSenseScriptLoader />
    </>
  );
};

export default function App() {
  return (
    <LanguageProvider>
      <AuthProvider>
        <RouterProvider>
          <CallProvider>
            <ThemeProvider>
              <PrivateChatProvider>
                <ConsentProvider>
                  <AppRoutes />
                  <PublicWidgets />
                </ConsentProvider>
              </PrivateChatProvider>
            </ThemeProvider>
          </CallProvider>
        </RouterProvider>
      </AuthProvider>
    </LanguageProvider>
  );
}
