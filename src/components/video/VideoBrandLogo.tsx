import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { useRouter } from '../../context/RouterContext';

interface VideoBrandLogoProps {
  compact?: boolean;
  onClick?: () => void;
}

export const VideoBrandLogo: React.FC<VideoBrandLogoProps> = ({ compact = false, onClick }) => {
  const { navigate } = useRouter();

  const handleClick = () => {
    if (onClick) onClick();
    else navigate('/videos');
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label="ChatLustora Videos Home"
      className="inline-flex items-center gap-2.5 text-left group cursor-pointer shrink-0"
    >
      <span className="w-8 h-8 rounded-lg bg-[#ED1670] text-white flex items-center justify-center shadow-[0_0_16px_rgba(237,22,112,0.45)] group-hover:scale-105 transition-transform">
        <svg viewBox="0 0 24 24" className="w-4 h-4 fill-white ml-0.5" aria-hidden="true">
          <path d="M8 5.14v13.72a1 1 0 001.52.85l11-6.86a1 1 0 000-1.7l-11-6.86A1 1 0 008 5.14z" />
        </svg>
      </span>
      <div className="leading-tight">
        <span className="font-extrabold text-white text-base sm:text-[17px] tracking-tight block">
          Chat<span className="text-[#ED1670]">Lustora</span>
        </span>
        {!compact && (
          <span className="text-[10px] font-bold uppercase tracking-widest text-[#9CA3B5] block">
            18+ Video Tube
          </span>
        )}
      </div>
    </button>
  );
};

export const VideoPlatformFooter: React.FC = () => {
  const { navigate } = useRouter();
  const year = new Date().getFullYear();

  return (
    <footer className="bg-[#0B0D12] border-t border-[#1D202A] text-[#9CA3B5] mt-auto">
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-8">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-8 pb-6 border-b border-[#1A1D26]">
          <div className="md:col-span-5 space-y-3">
            <VideoBrandLogo />
            <p className="text-xs leading-relaxed text-[#8E93A4] max-w-sm">
              18+ adult video tube and creator hub on ChatLustora. All uploaded videos are private-stored and reviewed by Administrators before public release.
            </p>
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-400">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>18+ Adult Compliance · Moderated Streaming</span>
            </div>
          </div>

          <div className="md:col-span-3 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-white">Discover Videos</h3>
            <ul className="space-y-1.5 text-xs">
              <li>
                <button type="button" onClick={() => navigate('/videos')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Video Home
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/popular')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Most Viewed
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/newest')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Newest Uploads
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/shorts')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Shorts
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/categories')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Categories
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/creator')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Creators
                </button>
              </li>
            </ul>
          </div>

          <div className="md:col-span-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-white">Community & Compliance</h3>
            <ul className="grid grid-cols-2 gap-1.5 text-xs">
              <li>
                <button type="button" onClick={() => navigate('/')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Community Chat
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/rooms')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Chat Rooms
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/videos/upload')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Upload Video
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/safety')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Safety Center
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/privacy')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Privacy Policy
                </button>
              </li>
              <li>
                <button type="button" onClick={() => navigate('/terms')} className="hover:text-[#FF5FA2] cursor-pointer">
                  Terms of Service
                </button>
              </li>
            </ul>
          </div>
        </div>

        <div className="pt-5 flex flex-col sm:flex-row items-center justify-between gap-3 text-[11px] text-[#6E7385]">
          <span>© {year} ChatLustora Video Platform · Strictly 18+ Only</span>
          <span>Zero tolerance for non-consensual or illegal media</span>
        </div>
      </div>
    </footer>
  );
};
