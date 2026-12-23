import React, { useEffect, useRef, useState } from 'react';
import { Ellipsis } from 'lucide-react';

/** On compact screens the same controls open below, never across the close button. */
export function LightboxActions({ children }: { children: React.ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) setExpanded(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      toggle.current?.focus();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape, true);
    };
  }, [expanded]);
  return (
    <div ref={host} className="shrink-0 lg:min-w-0 lg:shrink">
      <button type="button" ref={toggle} aria-expanded={expanded} aria-label="更多照片操作"
        onClick={() => setExpanded(value => !value)}
        className="lg:hidden w-11 h-11 grid place-items-center rounded-full bg-white/10">
        <Ellipsis className="w-5 h-5" />
      </button>
      <div role="group" aria-label="照片操作"
        onClick={event => {
          const button = (event.target as HTMLElement).closest('button, a');
          if (button && !button.matches('[aria-expanded], [data-keep-open]')) setExpanded(false);
        }}
        className={`${expanded ? 'flex' : 'hidden'} lg:flex flex-wrap gap-1.5 items-center justify-end max-lg:absolute max-lg:inset-x-3 max-lg:top-full max-lg:max-h-[calc(var(--viewer-height,100dvh)-5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-lg:overflow-y-auto max-lg:rounded-2xl max-lg:bg-zinc-900 max-lg:shadow-xl max-lg:p-3 max-lg:[&_button]:min-h-11 max-lg:[&_button]:min-w-11 max-lg:[&_button]:justify-center max-lg:[&_button_svg]:mx-auto`}>
        {children}
      </div>
    </div>
  );
}
