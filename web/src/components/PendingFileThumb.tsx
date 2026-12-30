import React, { useEffect, useState } from 'react';
import { Film, Image as ImageIcon } from 'lucide-react';
import { classifyClientMedia, isPreviewableImageFile } from '../lib/mediaFormats';

export const PendingFileThumb: React.FC<{ file: File; previewAllowed: boolean }> = React.memo(
  ({ file, previewAllowed }) => {
    const [url, setUrl] = useState<string | null>(null);
    const mediaType = classifyClientMedia(file.name);

    useEffect(() => {
      if (!previewAllowed || !isPreviewableImageFile(file)) {
        setUrl(null);
        return;
      }
      const objUrl = URL.createObjectURL(file);
      setUrl(objUrl);
      return () => URL.revokeObjectURL(objUrl);
    }, [file, previewAllowed]);

    if (url) {
      return (
        <img
          src={url}
          alt=""
          className="w-8 h-8 rounded-lg object-cover bg-zinc-200 dark:bg-zinc-800 shrink-0"
        />
      );
    }
    return (
      <div className="w-8 h-8 rounded-lg bg-zinc-200/80 dark:bg-zinc-800 text-zinc-500 flex items-center justify-center shrink-0">
        {mediaType === 'video' ? (
          <Film className="w-4 h-4 text-indigo-500" />
        ) : (
          <ImageIcon className="w-4 h-4" />
        )}
      </div>
    );
  },
);
PendingFileThumb.displayName = 'PendingFileThumb';
