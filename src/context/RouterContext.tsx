import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';

export type AppRoute =
  | '/'
  | '/age-gate'
  | '/guest-entry'
  | '/register'
  | '/dashboard'
  | '/user/register'
  | '/user/guest-entry'
  | '/user/login'
  | '/user/dashboard'
  | '/user/reset-password'
  | '/rooms'
  | '/chat'
  | '/messages'
  | '/random'
  | '/av-chat'
  | '/auth'
  | '/profile'
  | '/safety'
  | '/forum'
  | '/blog'
  | '/admin'
  | '/admin/login'
  | '/admin/dashboard'
  | '/admin/overview'
  | '/admin/members'
  | '/admin/moderators'
  | '/admin/super-users'
  | '/admin/bans'
  | '/admin/reports'
  | '/admin/broadcasts'
  | '/admin/videos'
  | '/admin/dating'
  | '/admin/shop'
  | '/admin/blog-forum'
  | '/admin/ads'
  | '/admin/settings'
  | '/admin/health'
  | '/admin/audit-logs'
  | '/super-user'
  | '/super-user/dashboard'
  | '/super-user/overview'
  | '/super-user/members'
  | '/super-user/moderators'
  | '/super-user/super-users'
  | '/super-user/audit-logs'
  | '/super-user/settings'
  | '/super-user/health'
  | '/moderator'
  | '/moderator/login'
  | '/moderator/dashboard'
  | '/privacy'
  | '/terms'
  | '/about'
  | '/contact'
  | '/help'
  | '/faq'
  | '/sitemap'
  | '/chat/indian'
  | '/chat/bangla'
  | '/chat/video'
  | '/dating'
  | '/shop'
  | '/videos'
  | '/videos/watch'
  | '/videos/category'
  | '/videos/search'
  | '/videos/upload'
  | '/videos/creator';

export type NavigationType = 'initial' | 'push' | 'pop';

interface RouterContextType {
  currentRoute: AppRoute;
  params: Record<string, string>;
  navigationType: NavigationType;
  navigationSeq: number;
  navigate: (route: AppRoute | string, routeParams?: Record<string, string>) => void;
  goBack: () => void;
}

const RouterContext = createContext<RouterContextType | undefined>(undefined);

function parsePath(rawTarget: string, searchStr?: string): { route: AppRoute; params: Record<string, string> } {
  const withoutHash = (rawTarget || '').split('#')[0];
  const qIdx = withoutHash.indexOf('?');
  let path = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const inlineSearch = qIdx >= 0 ? withoutHash.slice(qIdx) : '';

  if (!path || path === '' || path === '/') {
    path = '/';
  } else if (path.endsWith('/')) {
    path = path.replace(/\/+$/, '') || '/';
  }

  const queryParams: Record<string, string> = {};
  const effectiveSearch =
    searchStr !== undefined
      ? searchStr
      : inlineSearch || (typeof window !== 'undefined' && window.location.pathname === path ? window.location.search : '');
  if (effectiveSearch) {
    const sp = new URLSearchParams(effectiveSearch);
    sp.forEach((val, key) => {
      queryParams[key] = val;
    });
  }

  // Legacy & Alias Redirects
  if (path === '/register') return { route: '/user/register', params: {} };
  if (path === '/guest-entry') return { route: '/user/guest-entry', params: {} };
  if (path === '/auth' || path.startsWith('/auth/') || path === '/login') {
    return { route: '/user/login', params: {} };
  }
  if (
    path === '/dashboard' ||
    path.startsWith('/dashboard/') ||
    path === '/user/dashboard' ||
    path.startsWith('/user/dashboard/') ||
    path === '/profile' ||
    path.startsWith('/profile/')
  ) {
    return { route: '/user/dashboard', params: queryParams };
  }
  if (path === '/moderator') return { route: '/moderator/dashboard', params: {} };

  // Handle /chat/:roomId
  if (path.startsWith('/chat/')) {
    if (path === '/chat/indian') {
      return { route: '/chat/indian', params: {} };
    }
    if (path === '/chat/bangla') {
      return { route: '/chat/bangla', params: {} };
    }
    if (path === '/chat/video') {
      return { route: '/chat/video', params: {} };
    }
    const roomId = path.replace('/chat/', '');
    return { route: '/chat', params: { roomId } };
  }

  // Handle /forum/:topicId
  if (path.startsWith('/forum/')) {
    const topicId = path.replace('/forum/', '');
    return { route: '/forum', params: { topicId } };
  }

  // Handle /blog/:articleId
  if (path.startsWith('/blog/')) {
    const articleId = path.replace('/blog/', '');
    return { route: '/blog', params: { articleId } };
  }

  // Handle Video Platform routes
  if (path === '/videos') return { route: '/videos', params: queryParams };
  if (path === '/videos/upload') return { route: '/videos/upload', params: queryParams };
  if (path === '/videos/search') return { route: '/videos/search', params: queryParams };
  if (path === '/videos/categories') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'all' } };
  if (path === '/videos/popular') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'popular' } };
  if (path === '/videos/newest') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'newest' } };
  if (path === '/videos/shorts') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'shorts' } };
  if (path === '/videos/top-rated') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'top-rated' } };
  if (path === '/videos/trending') return { route: '/videos/category', params: { ...queryParams, categorySlug: 'trending' } };
  if (path.startsWith('/videos/tag/')) {
    const tag = decodeURIComponent(path.replace('/videos/tag/', ''));
    return { route: '/videos/search', params: { ...queryParams, tag } };
  }
  if (path.startsWith('/videos/watch/')) {
    const videoId = path.replace('/videos/watch/', '');
    return { route: '/videos/watch', params: { ...queryParams, videoId } };
  }
  if (path.startsWith('/videos/category/')) {
    const categorySlug = decodeURIComponent(path.replace('/videos/category/', ''));
    return { route: '/videos/category', params: { ...queryParams, categorySlug } };
  }
  if (path.startsWith('/videos/creator/')) {
    const creatorSlug = path.replace('/videos/creator/', '');
    return { route: '/videos/creator', params: { ...queryParams, creatorSlug } };
  }

  const validRoutes: AppRoute[] = [
    '/',
    '/age-gate',
    '/guest-entry',
    '/register',
    '/dashboard',
    '/user/register',
    '/user/guest-entry',
    '/user/login',
    '/user/dashboard',
    '/user/reset-password',
    '/rooms',
    '/chat',
    '/messages',
    '/random',
    '/av-chat',
    '/auth',
    '/profile',
    '/safety',
    '/forum',
    '/blog',
    '/admin',
    '/admin/login',
    '/admin/dashboard',
    '/admin/overview',
    '/admin/members',
    '/admin/moderators',
    '/admin/super-users',
    '/admin/bans',
    '/admin/reports',
    '/admin/broadcasts',
    '/admin/videos',
    '/admin/dating',
    '/admin/shop',
    '/admin/blog-forum',
    '/admin/ads',
    '/admin/settings',
    '/admin/health',
    '/admin/audit-logs',
    '/super-user',
    '/super-user/dashboard',
    '/super-user/overview',
    '/super-user/members',
    '/super-user/moderators',
    '/super-user/super-users',
    '/super-user/audit-logs',
    '/super-user/settings',
    '/super-user/health',
    '/moderator',
    '/moderator/login',
    '/moderator/dashboard',
    '/privacy',
    '/terms',
    '/about',
    '/contact',
    '/help',
    '/faq',
    '/sitemap',
    '/chat/indian',
    '/chat/bangla',
    '/chat/video',
    '/dating',
    '/shop',
    '/videos',
    '/videos/watch',
    '/videos/category',
    '/videos/search',
    '/videos/upload',
    '/videos/creator',
  ];

  if (validRoutes.includes(path as AppRoute)) {
    return { route: path as AppRoute, params: queryParams };
  }


  return { route: '/', params: {} };
}

export const RouterProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [routeState, setRouteState] = useState<{
    route: AppRoute;
    params: Record<string, string>;
    navigationType: NavigationType;
    navigationSeq: number;
  }>(() => {
    const initial =
      typeof window !== 'undefined'
        ? `${window.location.pathname || '/'}${window.location.search || ''}`
        : '/';
    const parsed = parsePath(initial);
    return {
      route: parsed.route,
      params: parsed.params,
      navigationType: 'initial',
      navigationSeq: 0,
    };
  });

  const navigate = useCallback((to: AppRoute | string, newParams: Record<string, string> = {}) => {
    let cleanPath = to;
    if (newParams.roomId && to === '/chat') {
      cleanPath = `/chat/${newParams.roomId}`;
    }

    const parsed = parsePath(cleanPath);
    if (typeof window !== 'undefined') {
      window.history.pushState(newParams, '', cleanPath);
      const isRoomDestination = parsed.route === '/chat' || parsed.route === '/chat/bangla';
      window.scrollTo({ top: 0, behavior: isRoomDestination ? 'auto' : 'smooth' });
    }
    setRouteState((prev) => ({
      route: parsed.route,
      params: { ...parsed.params, ...newParams },
      navigationType: 'push',
      navigationSeq: prev.navigationSeq + 1,
    }));
  }, []);

  const goBack = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.history.back();
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = (event: PopStateEvent) => {
      const current = `${window.location.pathname || '/'}${window.location.search || ''}`;
      const parsed = parsePath(current, window.location.search || '');
      const historyParams: Record<string, string> = {};
      if (event.state && typeof event.state === 'object') {
        for (const [key, val] of Object.entries(event.state as Record<string, unknown>)) {
          if (typeof val === 'string') {
            historyParams[key] = val;
          }
        }
      }
      setRouteState((prev) => ({
        route: parsed.route,
        params: { ...parsed.params, ...historyParams },
        navigationType: 'pop',
        navigationSeq: prev.navigationSeq,
      }));
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  return (
    <RouterContext.Provider
      value={{
        currentRoute: routeState.route,
        params: routeState.params,
        navigationType: routeState.navigationType,
        navigationSeq: routeState.navigationSeq,
        navigate,
        goBack,
      }}
    >
      {children}
    </RouterContext.Provider>
  );
};

export const useRouter = (): RouterContextType => {
  const context = useContext(RouterContext);
  if (!context) {
    throw new Error('useRouter must be used within a RouterProvider');
  }
  return context;
};

export const useOptionalRouter = (): RouterContextType | undefined => {
  return useContext(RouterContext);
};
