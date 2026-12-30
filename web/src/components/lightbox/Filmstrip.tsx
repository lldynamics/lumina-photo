import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useCachedSmallThumb } from '../timeline/MediaTile';
import { decodeThumbHashUrl } from '../../lib/thumbhash';
import type { MediaItem } from '../../lib/types';

const step = 52;

// A long directory can contain thousands of items. Only subscribe to the visible
// thumbnails and never start another download or touch a public share's cache.
function Thumbnail({ item }: { item: MediaItem }) {
  const { cachedBlobUrl: url } = useCachedSmallThumb(item.id, true, item.mtimeMs);
  const src = url ?? decodeThumbHashUrl(item.thumbhash);
  return src ? <img src={src} alt="" draggable={false} className="relative size-full object-cover" /> : null;
}

export function Filmstrip({ items, index, choose }: {
  items: MediaItem[];
  index: number;
  choose: (id: number) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const start = Math.max(0, Math.floor(el.scrollLeft / step) - 2);
    const end = Math.ceil((el.scrollLeft + el.clientWidth) / step) + 2;
    setRange(prev => prev.start === start && prev.end === end ? prev : { start, end });
  }, []);
  useLayoutEffect(() => {
    const el = strip.current!;
    const center = () => {
      el.scrollLeft = (index + 0.5) * step - el.clientWidth / 2;
      measure();
    };
    center();
    const observer = new ResizeObserver(center);
    observer.observe(el);
    return () => observer.disconnect();
  }, [index, measure]);
  return (
    <div ref={strip} role="group" aria-label="照片胶片条" onScroll={measure}
      className="relative z-20 shrink-0 overflow-x-auto overscroll-x-contain mx-2 py-1.5 [@media(max-height:30rem)]:hidden">
      <div className="relative h-12 mx-auto" style={{ width: items.length * step }}>
        {items.slice(range.start, range.end).map((item, offset) => {
          const position = range.start + offset;
          return <button key={item.id} type="button" tabIndex={position === index ? 0 : -1}
            onClick={() => choose(item.id)} aria-current={position === index ? 'true' : undefined}
            aria-label={`第 ${position + 1} 张，${item.filename}`} title={item.filename}
            style={{ left: position * step + 2 }}
            className="absolute top-0 size-12 overflow-hidden rounded-lg bg-zinc-800 border-2 border-transparent opacity-60 hover:opacity-100 transition-all duration-150 aria-current:border-teal-400 aria-current:opacity-100 aria-current:scale-105 aria-current:shadow-lg aria-current:shadow-teal-500/25 focus-visible:outline-white focus-visible:-outline-offset-4">
            <span aria-hidden="true" className="absolute inset-0 grid place-items-center text-xs">{position + 1}</span>
            <Thumbnail item={item} />
          </button>;
        })}
      </div>
    </div>
  );
}
