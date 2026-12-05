import React, { useEffect, useMemo, useState } from 'react';

interface AvatarViewProps {
  avatar?: string | null;
  nickname?: string;
  fallback?: string;
  className?: string;
}

const DEFAULT_AVATAR = '👤';

function isSafeRenderableImageUrl(value: string): boolean {
  if (!value || value.length > 2048) return false;
  if (/[\u0000-\u001F\u007F\s<>"]/.test(value) || value.includes('\\') || value.includes('..')) {
    return false;
  }
  if (value.startsWith('//')) return false;
  if (value.startsWith('/')) return true;
  if (value.startsWith('https://') || value.startsWith('http://')) return true;
  if (value.startsWith('blob:')) return true;
  // Allow only raster data:image/* base64 payloads; never allow SVG script vectors
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(value)) return true;
  return false;
}

function looksLikeUrlOrFilePath(value: string): boolean {
  if (!value) return false;
  const lower = value.toLowerCase();
  if (
    lower.includes('/') ||
    lower.includes('\\') ||
    lower.startsWith('http:') ||
    lower.startsWith('https:') ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:')
  ) {
    return true;
  }
  if (/\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)(\?|#|$)/i.test(lower)) {
    return true;
  }
  return false;
}

export function resolveSafeFallbackText(fallback?: string): string {
  const clean = (fallback || '').trim();
  if (!clean || looksLikeUrlOrFilePath(clean)) {
    return DEFAULT_AVATAR;
  }
  return clean;
}

export function resolveAvatarRenderState(
  avatar: string | null | undefined,
  imgError: boolean,
  fallback?: string
): { mode: 'image'; src: string } | { mode: 'fallback'; text: string } {
  const trimmed = (avatar || '').trim();
  if (trimmed && !imgError && isSafeRenderableImageUrl(trimmed)) {
    return { mode: 'image', src: trimmed };
  }

  // Never render a failed, invalid, or URL-like string as visible avatar text
  if (!trimmed || imgError || looksLikeUrlOrFilePath(trimmed)) {
    return { mode: 'fallback', text: resolveSafeFallbackText(fallback) };
  }

  // Preserve valid emoji or short default text avatars
  return { mode: 'fallback', text: trimmed };
}

export const AvatarView: React.FC<AvatarViewProps> = ({
  avatar,
  nickname,
  fallback = DEFAULT_AVATAR,
  className = 'w-10 h-10 rounded-full',
}) => {
  const trimmed = useMemo(() => (avatar || '').trim(), [avatar]);
  const [imgError, setImgError] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  // Reset image error and loading state whenever the avatar source changes
  useEffect(() => {
    setImgError(false);
    setImgLoaded(false);
  }, [trimmed]);

  const renderState = resolveAvatarRenderState(trimmed, imgError, fallback);

  const containerClasses = className.includes('rounded-')
    ? className
    : `${className} rounded-full`;

  if (renderState.mode === 'image') {
    const safeFallback = resolveSafeFallbackText(fallback);
    return (
      <div
        data-testid="avatar-view"
        className={`${containerClasses} relative overflow-hidden bg-slate-200 dark:bg-slate-800 flex items-center justify-center shrink-0 select-none`}
      >
        {!imgLoaded && (
          <span
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400"
          >
            {safeFallback}
          </span>
        )}
        <img
          src={renderState.src}
          alt={nickname ? `${nickname} avatar` : 'User avatar'}
          referrerPolicy="no-referrer"
          decoding="async"
          loading="lazy"
          onLoad={() => setImgLoaded(true)}
          onError={() => {
            setImgError(true);
            setImgLoaded(false);
          }}
          className={`w-full h-full object-cover transition-opacity duration-150 motion-reduce:transition-none ${
            imgLoaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="avatar-view"
      role="img"
      aria-label={nickname ? `${nickname} avatar` : 'Default avatar'}
      className={`${containerClasses} overflow-hidden bg-gradient-to-tr from-violet-600 to-indigo-600 flex items-center justify-center text-white font-bold shrink-0 select-none`}
    >
      <span aria-hidden="true">{renderState.text}</span>
    </div>
  );
};
