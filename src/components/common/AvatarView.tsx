import React, { useState } from 'react';

interface AvatarViewProps {
  avatar?: string;
  nickname?: string;
  className?: string;
}

export const AvatarView: React.FC<AvatarViewProps> = ({
  avatar,
  nickname,
  className = 'w-10 h-10 rounded-full',
}) => {
  const [imgError, setImgError] = useState(false);
  const trimmed = (avatar || '').trim();
  const isImage = Boolean(
    trimmed &&
      (trimmed.startsWith('/') || trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('data:image/')) &&
      !imgError
  );

  const containerClasses = className.includes('rounded-')
    ? className
    : `${className} rounded-full`;

  if (isImage) {
    return (
      <div className={`${containerClasses} overflow-hidden bg-slate-800 flex items-center justify-center shrink-0`}>
        <img
          src={trimmed}
          alt={nickname || 'Avatar'}
          className="w-full h-full object-cover"
          loading="lazy"
          onError={() => setImgError(true)}
        />
      </div>
    );
  }

  return (
    <div className={`${containerClasses} overflow-hidden bg-gradient-to-tr from-violet-600 to-indigo-600 flex items-center justify-center text-white font-bold shrink-0 select-none`}>
      {trimmed || '👤'}
    </div>
  );
};
