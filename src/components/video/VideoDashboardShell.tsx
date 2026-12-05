import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Award,
  Clock,
  Flame,
  FolderOpen,
  Globe,
  Home,
  Menu,
  MessageSquare,
  Moon,
  Radio,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  TrendingUp,
  Upload,
  User,
  Users,
  Video,
  X,
  Zap,
} from 'lucide-react';
import { useRouter } from '../../context/RouterContext';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { useTheme } from '../../context/ThemeContext';
import { usePrivateChat } from '../../context/PrivateChatContext';
import { videoPlatformService } from '../../services/videoPlatformService';
import type { VideoCategory } from '../../types';
import { AvatarView } from '../common/AvatarView';
import { VideoBrandLogo } from './VideoBrandLogo';

interface VideoDashboardShellProps {
  activeNavId:
    | 'home'
    | 'videos'
    | 'newest'
    | 'popular'
    | 'categories'
    | 'shorts'
    | 'trending'
    | 'top_rated'
    | 'live'
    | 'creators'
    | 'upload';
  searchQuery?: string;
  onSearchChange?: (value: string) => void;
  rightSidebar?: React.ReactNode;
  categories?: VideoCategory[];
  children: React.ReactNode;
}

export const VideoDashboardShell: React.FC<VideoDashboardShellProps> = ({
  activeNavId,
  searchQuery,
  onSearchChange,
  rightSidebar,
  categories: passedCategories,
  children,
}) => {
  const { navigate } = useRouter();
  const { user, hasActiveSession, is18Verified, ageDeclarationAccepted } = useAuth();
  const isTrusted18Verified = Boolean(is18Verified || user?.is18Verified);
  const hasAdultDeclaration = Boolean(
    isTrusted18Verified || ageDeclarationAccepted || user?.ageDeclarationAccepted
  );
  const { language, setLanguage } = useLanguage();
  const { resolvedTheme, setTheme } = useTheme();
  const { totalUnreadCount } = usePrivateChat();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [localSearch, setLocalSearch] = useState(searchQuery || '');
  const [sidebarCategories, setSidebarCategories] = useState<VideoCategory[]>(passedCategories || []);

  useEffect(() => {
    if (passedCategories && passedCategories.length > 0) {
      setSidebarCategories(passedCategories);
      return;
    }
    let active = true;
    videoPlatformService
      .listCategories()
      .then((res) => {
        if (active && res.ok && res.data?.categories) {
          setSidebarCategories(res.data.categories);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [passedCategories]);

  const controlledSearch = searchQuery !== undefined ? searchQuery : localSearch;

  const handleSearchInput = (val: string) => {
    setLocalSearch(val);
    onSearchChange?.(val);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = controlledSearch.trim();
    if (trimmed) {
      navigate(`/videos/search?q=${encodeURIComponent(trimmed)}`);
    } else {
      navigate('/videos/search');
    }
  };

  const headerSubNav = [
    { id: 'home', label: language === 'bn' ? 'হোম' : 'Home', icon: Home, route: '/videos' },
    { id: 'videos', label: language === 'bn' ? 'সব ভিডিও' : 'Videos', icon: Video, route: '/videos/category/all' },
    { id: 'newest', label: language === 'bn' ? 'সর্বশেষ' : 'Newest', icon: Clock, route: '/videos/newest' },
    { id: 'popular', label: language === 'bn' ? 'জনপ্রিয়' : 'Popular', icon: TrendingUp, route: '/videos/popular' },
    { id: 'categories', label: language === 'bn' ? 'ক্যাটাগরি' : 'Categories', icon: FolderOpen, route: '/videos/categories' },
    { id: 'shorts', label: language === 'bn' ? 'শর্টস' : 'Shorts', icon: Zap, route: '/videos/shorts' },
    { id: 'creators', label: language === 'bn' ? 'ক্রিয়েটরস' : 'Creators', icon: Users, route: '/videos/creator' },
    { id: 'upload', label: language === 'bn' ? 'আপলোড' : 'Upload', icon: Upload, route: '/videos/upload' },
  ] as const;

  const sidebarPrimaryNav = [
    { id: 'home', label: language === 'bn' ? 'হোম' : 'Home', icon: Home, route: '/videos' },
    { id: 'trending', label: language === 'bn' ? 'ট্রেন্ডিং' : 'Trending', icon: Flame, route: '/videos/trending' },
    { id: 'popular', label: language === 'bn' ? 'সর্বাধিক দেখা' : 'Most Viewed', icon: TrendingUp, route: '/videos/popular' },
    { id: 'top_rated', label: language === 'bn' ? 'টপ রেটেড' : 'Top Rated', icon: Award, route: '/videos/top-rated' },
    { id: 'shorts', label: language === 'bn' ? 'শর্টস' : 'Shorts', icon: Zap, route: '/videos/shorts' },
  ] as const;

  const go = (route: string) => {
    setMobileMenuOpen(false);
    navigate(route);
  };

  const renderSidebarInner = () => (
    <div className="flex flex-col h-full bg-[#111319] border-r border-[#1F222C] select-none">
      {/* Brand Header */}
      <div className="h-16 px-4 flex items-center justify-between border-b border-[#1F222C]">
        <VideoBrandLogo onClick={() => go('/videos')} />
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-[#1B1E28]"
          aria-label="Close video navigation"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Navigation */}
      <div className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        <nav aria-label="Video Discovery navigation" className="space-y-1">
          {sidebarPrimaryNav.map((item) => {
            const Icon = item.icon;
            const isActive = item.id === activeNavId;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => go(item.route)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-all cursor-pointer ${
                  isActive
                    ? 'bg-[#ED1670] text-white shadow-md shadow-[#ED1670]/25'
                    : 'text-[#A0A4B3] hover:text-white hover:bg-[#191C26]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Live Categories from DB (Zero fake counts) */}
        {sidebarCategories.length > 0 && (
          <div className="border-t border-[#1F222C] pt-4 space-y-1">
            <div className="px-3.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#64687A] flex items-center justify-between">
              <span>{language === 'bn' ? 'ক্যাটাগরি' : 'Categories'}</span>
              <button
                type="button"
                onClick={() => go('/videos/categories')}
                className="text-[#ED1670] hover:text-[#FF5FA2] cursor-pointer"
              >
                All
              </button>
            </div>
            {sidebarCategories.slice(0, 8).map((cat) => (
              <button
                key={cat.slug}
                type="button"
                onClick={() => go(`/videos/category/${encodeURIComponent(cat.slug)}`)}
                className="w-full flex items-center gap-2.5 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[#ED1670]/80 shrink-0" />
                <span className="truncate">{cat.name[language] || cat.name.en}</span>
              </button>
            ))}
          </div>
        )}

        <div className="border-t border-[#1F222C] pt-4 space-y-1">
          <div className="px-3.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#64687A]">
            {language === 'bn' ? 'অ্যাকাউন্ট ও চ্যাট' : 'Account & Chat'}
          </div>
          <button
            type="button"
            onClick={() => go(hasActiveSession ? '/user/dashboard' : '/user/login')}
            className="w-full flex items-center gap-3 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
          >
            <User className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{language === 'bn' ? 'প্রোফাইল' : 'Profile'}</span>
          </button>
          <button
            type="button"
            onClick={() => go('/messages')}
            className="w-full flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
          >
            <span className="flex items-center gap-3 truncate">
              <MessageSquare className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{language === 'bn' ? 'মেসেজ' : 'Messages'}</span>
            </span>
            {totalUnreadCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-md bg-[#ED1670] text-white text-[10px] font-bold tabular-nums">
                {totalUnreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => go('/rooms')}
            className="w-full flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
          >
            <span className="flex items-center gap-3 truncate">
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{language === 'bn' ? 'চ্যাট রুমস' : 'Chat Rooms'}</span>
            </span>
            <ArrowUpRight className="w-3.5 h-3.5 text-[#64687A]" />
          </button>
          <button
            type="button"
            onClick={() => go('/chat/video')}
            className="w-full flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
          >
            <span className="flex items-center gap-3 truncate">
              <Radio className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{language === 'bn' ? 'ভয়েস ও ক্যাম চ্যাট' : 'Voice & Cam'}</span>
            </span>
            <ArrowUpRight className="w-3.5 h-3.5 text-[#64687A]" />
          </button>
          <button
            type="button"
            onClick={() => go('/user/dashboard')}
            className="w-full flex items-center gap-3 px-3.5 py-2 rounded-xl text-xs font-medium text-[#A0A4B3] hover:text-white hover:bg-[#191C26] transition-all cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{language === 'bn' ? 'সেটিংস' : 'Settings'}</span>
          </button>
        </div>

        {/* Creator CTA */}
        <div className="p-4 rounded-2xl bg-gradient-to-br from-[#1C1629] to-[#141720] border border-[#2C2038]">
          <h4 className="text-sm font-bold text-white mb-1">
            {language === 'bn' ? 'ক্রিয়েটর হিসেবে যোগ দিন' : 'Become a Creator'}
          </h4>
          <p className="text-xs text-[#9CA3B5] leading-relaxed mb-3">
            {language === 'bn'
              ? 'কমিউনিটির সাথে আপনার ভ্লগ এবং ক্যাম রিপ্লে শেয়ার করুন।'
              : 'Upload MP4 or WebM videos and grow your channel on ChatLustora.'}
          </p>
          <button
            type="button"
            onClick={() => go('/videos/upload')}
            className="w-full py-2 rounded-xl bg-[#ED1670] hover:bg-[#ff2680] text-white text-xs font-bold transition-colors cursor-pointer"
          >
            {language === 'bn' ? 'আপলোড করুন' : 'Start Uploading'}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#090A0D] text-[#F3F4F6] flex overflow-x-clip">
      {/* Sticky Left Sidebar (Desktop) */}
      <aside className="hidden lg:block w-[240px] shrink-0">
        <div className="sticky top-0 h-screen">{renderSidebarInner()}</div>
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-64 max-w-[85vw] h-full">
            {renderSidebarInner()}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* 2-Row Video Header */}
        <header className="sticky top-0 z-30 bg-[#0F1117]/95 backdrop-blur border-b border-[#1F222C]">
          {/* Row 1: Brand, Search, Community + Auth */}
          <div className="h-16 px-4 sm:px-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0 shrink-0">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden p-2 rounded-xl bg-[#181A22] border border-[#242834] text-slate-300 hover:text-white cursor-pointer"
                aria-label="Open video menu"
              >
                <Menu className="w-4 h-4" />
              </button>
              <div className="lg:hidden">
                <VideoBrandLogo compact />
              </div>
              <button
                type="button"
                onClick={() => go('/')}
                className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#171921] border border-[#242834] text-xs font-semibold text-[#C5C9D6] hover:text-white hover:border-[#ED1670]/50 transition-colors shrink-0 cursor-pointer"
              >
                <Home className="w-3.5 h-3.5 text-[#ED1670]" />
                <span>Community</span>
              </button>
            </div>

            {/* Center Search Bar */}
            <form onSubmit={handleSearchSubmit} className="flex-1 max-w-lg min-w-0">
              <div className="relative">
                <Search className="w-4 h-4 text-[#717688] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={controlledSearch}
                  onChange={(e) => handleSearchInput(e.target.value)}
                  placeholder={language === 'bn' ? 'ভিডিও, ট্যাগ বা ক্রিয়েটর খুঁজুন...' : 'Search videos, #tags, or creators...'}
                  className="w-full pl-10 pr-4 py-2 rounded-xl bg-[#171921] border border-[#242834] text-sm text-white placeholder-[#717688] focus:outline-none focus:border-[#ED1670] transition-colors"
                />
              </div>
            </form>

            {/* Right Controls */}
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setLanguage(language === 'en' ? 'bn' : 'en')}
                title="Switch language"
                className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#171921] border border-[#242834] text-xs font-semibold text-[#D1D5DB] hover:text-white cursor-pointer"
              >
                <Globe className="w-3.5 h-3.5 text-[#ED1670]" />
                <span>{language.toUpperCase()}</span>
              </button>

              <button
                type="button"
                onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
                title="Toggle theme"
                aria-label="Toggle theme"
                className="hidden sm:inline-flex p-2 rounded-lg bg-[#171921] border border-[#242834] text-[#D1D5DB] hover:text-white cursor-pointer"
              >
                {resolvedTheme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>

              {hasActiveSession ? (
                <div className="flex items-center gap-2">
                  {hasAdultDeclaration && (
                    <span
                      title={isTrusted18Verified ? '18+ Verified Account' : '18+ Age Declaration Active'}
                      className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-950/60 border border-emerald-800/60 text-emerald-300 text-[11px] font-semibold"
                    >
                      <ShieldCheck className="w-3 h-3" />
                      <span>18+</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => go('/user/dashboard')}
                    className="inline-flex items-center gap-2 pl-1.5 pr-3 py-1 rounded-xl bg-[#171921] border border-[#242834] hover:border-[#ED1670]/60 text-xs font-semibold text-white cursor-pointer"
                  >
                    <AvatarView
                      avatar={user.avatar}
                      nickname={user.nickname}
                      fallback={(user.nickname || 'U').charAt(0).toUpperCase()}
                      className="w-6 h-6 rounded-lg text-[10px]"
                    />
                    <span className="hidden sm:inline max-w-[100px] truncate">{user.nickname}</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={() => go('/user/login')}
                    className="px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold text-[#D1D5DB] hover:text-white bg-[#171921] border border-[#242834] cursor-pointer"
                  >
                    Login
                  </button>
                  <button
                    type="button"
                    onClick={() => go('/user/register')}
                    className="px-3 sm:px-3.5 py-1.5 rounded-xl text-xs font-bold text-white bg-[#ED1670] hover:bg-[#ff2680] transition-colors cursor-pointer"
                  >
                    Sign Up
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Row 2: Single-Row Scrollable Video Navigation Strip */}
          <nav
            aria-label="Video Platform sections"
            className="px-4 sm:px-6 h-11 border-t border-[#181B24] flex items-center gap-1.5 overflow-x-auto no-scrollbar"
          >
            {headerSubNav.map((item) => {
              const Icon = item.icon;
              const isActive = item.id === activeNavId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => go(item.route)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-[#ED1670] text-white shadow-xs shadow-[#ED1670]/30'
                      : 'text-[#A0A4B3] hover:text-white hover:bg-[#191C26]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {/* Central Content + Optional Right Sidebar */}
        <div className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 py-6 flex flex-col xl:flex-row gap-6">
          <div className="flex-1 min-w-0">{children}</div>
          {rightSidebar && (
            <aside className="w-full xl:w-[300px] shrink-0 space-y-5">{rightSidebar}</aside>
          )}
        </div>
      </div>
    </div>
  );
};
