import React from 'react';
import { Eye, Film, Flame, Play, ShieldCheck, Star, Zap } from 'lucide-react';
import type { VideoItem } from '../../types';
import { useRouter } from '../../context/RouterContext';
import { AvatarView } from '../common/AvatarView';

interface VideoCardProps {
  video: VideoItem;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const VideoCard: React.FC<VideoCardProps> = ({ video }) => {
  const { navigate } = useRouter();
  const durationLabel = formatDuration(video.durationSeconds);
  const previewTags = Array.isArray(video.tags) ? video.tags.slice(0, 3) : [];

  return (
    <article
      onClick={() => navigate(`/videos/watch/${video.id}`)}
      className="bg-[#111319] border border-[#1E222D] hover:border-[#ED1670]/65 rounded-2xl overflow-hidden transition-all group cursor-pointer flex flex-col shadow-lg"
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
          <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/85 text-[10px] font-mono text-white tabular-nums">
            {durationLabel}
          </span>
        )}

        <div className="absolute top-2 left-2 flex flex-wrap items-center gap-1.5">
          {video.isShort && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#ED1670] text-[10px] font-bold text-white uppercase tracking-wider">
              <Zap className="w-2.5 h-2.5" />
              Short
            </span>
          )}
          {video.isTrending && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-orange-600 text-[10px] font-bold text-white uppercase tracking-wider">
              <Flame className="w-2.5 h-2.5" />
              Trending
            </span>
          )}
          {video.isFeatured && !video.isTrending && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-violet-600 text-[10px] font-bold text-white uppercase tracking-wider">
              <Star className="w-2.5 h-2.5" />
              Featured
            </span>
          )}
        </div>
      </div>

      <div className="p-4 flex flex-col flex-1 justify-between gap-3">
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] text-[#8E93A4]">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                navigate(`/videos/category/${encodeURIComponent(video.categorySlug)}`);
              }}
              className="text-[#ED1670] hover:text-[#FF5FA2] font-semibold uppercase tracking-wide cursor-pointer"
            >
              {video.categorySlug}
            </button>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Eye className="w-3 h-3" />
              {video.viewCount} views
            </span>
          </div>

          <h4 className="font-bold text-white text-sm line-clamp-2 group-hover:text-[#FF5FA2] transition-colors">
            {video.title}
          </h4>

          {previewTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {previewTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/videos/tag/${encodeURIComponent(tag)}`);
                  }}
                  className="px-2 py-0.5 rounded-md bg-[#181B24] hover:bg-[#ED1670]/20 border border-[#252936] hover:border-[#ED1670]/50 text-[10px] font-medium text-[#B3B8C8] hover:text-[#FF5FA2] transition-colors cursor-pointer"
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="pt-2.5 border-t border-[#1D202A] flex items-center justify-between text-xs text-[#8E93A4]">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              navigate(`/videos/creator/${encodeURIComponent(video.uploaderNickname)}`);
            }}
            className="flex items-center gap-2 min-w-0 hover:text-white transition-colors cursor-pointer"
          >
            <AvatarView
              nickname={video.uploaderNickname}
              fallback={(video.uploaderNickname || 'U').charAt(0).toUpperCase()}
              className="w-5 h-5 rounded-md text-[10px]"
            />
            <span className="truncate max-w-[140px] text-[#C5C9D6] font-medium hover:text-[#FF5FA2]">
              {video.uploaderNickname}
            </span>
          </button>
          <span className="inline-flex items-center gap-1 text-[10px] text-emerald-400 font-semibold shrink-0">
            <ShieldCheck className="w-3 h-3" />
            18+
          </span>
        </div>
      </div>
    </article>
  );
};
