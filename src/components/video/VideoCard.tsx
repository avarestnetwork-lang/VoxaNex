import React from 'react';
import { Eye, Film, Play, ShieldCheck } from 'lucide-react';
import type { VideoItem } from '../../types';
import { useRouter } from '../../context/RouterContext';

interface VideoCardProps {
  video: VideoItem;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const VideoCard: React.FC<VideoCardProps> = ({ video }) => {
  const { navigate } = useRouter();
  const durationLabel = formatDuration(video.durationSeconds);

  return (
    <article
      onClick={() => navigate(`/videos/watch/${video.id}`)}
      className="bg-[#111319] border border-[#1E222D] hover:border-[#ED1670]/60 rounded-2xl overflow-hidden transition-all group cursor-pointer flex flex-col shadow-lg"
    >
      <div className="relative aspect-video bg-[#08090C] overflow-hidden flex items-center justify-center">
        {video.thumbnailUrl ? (
          <img
            src={video.thumbnailUrl}
            alt={video.title}
            loading="lazy"
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : (
          <div className="flex flex-col items-center justify-center gap-1.5 text-[#5D6274]">
            <Film className="w-8 h-8" />
            <span className="text-[11px] font-medium">18+ Community Video</span>
          </div>
        )}

        <div className="absolute inset-0 bg-black/35 group-hover:bg-black/15 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100">
          <div className="w-11 h-11 rounded-full bg-[#ED1670] text-white flex items-center justify-center shadow-lg shadow-[#ED1670]/35">
            <Play className="w-5 h-5 ml-0.5 fill-white" />
          </div>
        </div>

        {durationLabel && (
          <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/80 text-[10px] font-mono text-white tabular-nums">
            {durationLabel}
          </span>
        )}

        {video.isTrending && (
          <span className="absolute top-2 left-2 px-2 py-0.5 rounded bg-[#ED1670] text-[10px] font-bold text-white uppercase tracking-wider">
            Trending
          </span>
        )}
      </div>

      <div className="p-4 flex flex-col flex-1 justify-between gap-3">
        <div>
          <div className="flex items-center justify-between text-[11px] text-[#8E93A4] mb-1">
            <span className="text-[#ED1670] font-semibold uppercase tracking-wide">
              {video.categorySlug}
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Eye className="w-3 h-3" />
              {video.viewCount} views
            </span>
          </div>
          <h4 className="font-bold text-white text-sm line-clamp-2 group-hover:text-[#FF5FA2] transition-colors">
            {video.title}
          </h4>
        </div>

        <div className="pt-2.5 border-t border-[#1D202A] flex items-center justify-between text-xs text-[#8E93A4]">
          <span className="truncate max-w-[160px] text-[#C5C9D6] font-medium">
            {video.uploaderNickname}
          </span>
          <span className="inline-flex items-center gap-1 text-[10px] text-emerald-400 font-semibold">
            <ShieldCheck className="w-3 h-3" />
            18+
          </span>
        </div>
      </div>
    </article>
  );
};
