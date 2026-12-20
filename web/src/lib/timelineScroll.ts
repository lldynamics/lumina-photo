// A single very tall CSS box is clamped by the browser. Keep the scrollbar
// within a bounded height and translate only the currently rendered tiles.
// Header content and bottom padding still scroll one CSS pixel at a time.
export const MAX_CANVAS_HEIGHT = 16_000_000;

export function timelineScrollRange(height: number, viewport: number, header: number) {
  const canvasHeight = Math.min(height, MAX_CANVAS_HEIGHT);
  const full = Math.max(0, height - viewport);
  const native = Math.max(0, canvasHeight - viewport);
  const convert = (top: number, from: number, to: number) => {
    if (from === to || top <= header) return top;
    const y = top - header;
    if (y >= from) return top + (to - from);
    return header + y * (to / from);
  };
  return {
    canvasHeight,
    compressed: canvasHeight < height,
    toNative: (top: number) => convert(top, full, native),
    toLogical: (top: number) => convert(top, native, full),
  };
}

type ScrollRange = ReturnType<typeof timelineScrollRange>;

export function logicalScrollTop(range: ScrollRange, native: number,
  previous: { range: ScrollRange; native: number; top: number }, requested?: number) {
  if (!range.compressed) return native;
  // Preserve a precise jump through the browser's rounding and its delayed
  // scroll event. Measuring a page changes the range even when the scrollbar
  // is still pinned to the same physical bottom pixel.
  if (requested !== undefined && Math.abs(native - range.toNative(requested)) <= 1) return requested;
  if (requested === undefined && previous.range === range && previous.native === native) return previous.top;
  return range.toLogical(native);
}
