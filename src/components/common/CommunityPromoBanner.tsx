import React from 'react';
import { ArrowRight, MessageSquare } from 'lucide-react';
import { useRouter } from '../../context/RouterContext';

export interface CommunityPromoBannerProps {
  className?: string;
  variant?: 'sidebar' | 'watch';
}

export const CommunityPromoBanner: React.FC<CommunityPromoBannerProps> = ({
  className = '',
  variant = 'sidebar',
}) => {
  const { navigate } = useRouter();

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    ) {
      return;
    }
    e.preventDefault();
    navigate('/chat');
  };

  if (variant === 'watch') {
    return (
      <a
        href="/chat"
        onClick={handleClick}
        aria-label="View Our Community — Connect and make friends on ChatLustora. Visit ChatLustora"
        className={`block relative rounded-2xl overflow-hidden bg-gradient-to-r from-[#1E1225] via-[#14121B] to-[#111319] border border-[#ED1670]/40 p-5 sm:p-6 shadow-xl hover:border-[#ED1670] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF5FA2] focus-visible:ring-offset-2 focus-visible:ring-offset-[#090A0D] transition-all cursor-pointer group ${className}`}
      >
        <div className="absolute -right-10 -bottom-10 w-48 h-48 bg-[#ED1670]/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative z-10 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="space-y-2 max-w-xl">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-[#ED1670]/20 text-[#FF5FA2] text-[11px] font-bold tracking-wide uppercase">
              <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
              <span>View Our Community</span>
            </div>
            <h3 className="text-base sm:text-lg font-bold text-white group-hover:text-[#FF5FA2] transition-colors leading-snug">
              Connect and make friends on ChatLustora
            </h3>
            <p className="text-xs sm:text-sm text-[#9CA3B5] leading-relaxed">
              Join live rooms, private messaging, and active public discussions with verified members and guests.
            </p>
          </div>
          <span className="py-3 px-6 rounded-xl bg-[#ED1670] group-hover:bg-[#ff2680] text-white text-xs sm:text-sm font-bold transition-colors flex items-center justify-center gap-2 shadow-lg shadow-[#ED1670]/30 shrink-0">
            <span>Visit ChatLustora</span>
            <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" aria-hidden="true" />
          </span>
        </div>
      </a>
    );
  }

  return (
    <a
      href="/chat"
      onClick={handleClick}
      aria-label="View Our Community — Connect and make friends on ChatLustora. Visit ChatLustora"
      className={`block relative rounded-2xl overflow-hidden bg-gradient-to-br from-[#1E1225] via-[#14121B] to-[#0D0E13] border border-[#ED1670]/40 p-5 shadow-xl hover:border-[#ED1670] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF5FA2] focus-visible:ring-offset-2 focus-visible:ring-offset-[#090A0D] transition-all cursor-pointer group ${className}`}
    >
      <div className="absolute top-0 right-0 w-32 h-32 bg-[#ED1670]/10 rounded-full blur-2xl pointer-events-none" />
      <div className="relative z-10 space-y-3">
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#ED1670]/20 text-[#FF5FA2] text-[11px] font-bold tracking-wide uppercase">
          <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
          <span>View Our Community</span>
        </div>

        <div>
          <h3 className="text-base font-bold text-white group-hover:text-[#FF5FA2] transition-colors leading-snug">
            Connect and make friends on ChatLustora
          </h3>
          <p className="text-xs text-[#9CA3B5] mt-1 leading-relaxed">
            Join live rooms, private messaging, and active public discussions with verified members and guests.
          </p>
        </div>

        <span className="w-full py-2.5 px-4 rounded-xl bg-[#ED1670] group-hover:bg-[#ff2680] text-white text-xs font-bold transition-colors flex items-center justify-center gap-2 shadow-lg shadow-[#ED1670]/30">
          <span>Visit ChatLustora</span>
          <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" aria-hidden="true" />
        </span>
      </div>
    </a>
  );
};
