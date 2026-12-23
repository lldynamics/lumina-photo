export function scrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}

/** A fold can change the usable regions without firing a window resize. */
export function observeViewportChanges(
  onChange: () => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener' | 'matchMedia'> = window,
) {
  const queries = [
    '(horizontal-viewport-segments: 2)',
    '(vertical-viewport-segments: 2)',
    '(device-posture: folded)',
  ].map(query => target.matchMedia(query));
  target.addEventListener('resize', onChange);
  for (const query of queries) query.addEventListener('change', onChange);
  return () => {
    target.removeEventListener('resize', onChange);
    for (const query of queries) query.removeEventListener('change', onChange);
  };
}
