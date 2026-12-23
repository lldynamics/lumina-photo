import type { Adjustments } from './mobileSync';

// Use the phone's clockwise rotation, top-origin crop centre and ratios. Render
// a bounded thumbnail only. Core Image colour effects are approximations here.
export function cropArea(w: number, h: number, edit: Adjustments) {
  const width = edit.turn % 2 ? h : w;
  const height = edit.turn % 2 ? w : h;
  const aspect = (edit.ratio === '原比例' || edit.ratio === '自由') ? width / height :
    edit.ratio === '方形' ? 1 : edit.ratio === '横幅' ? 16 / 9 : 3 / 4;
  const cw = Math.min(width, height * aspect) * edit.crop;
  const ch = edit.ratio === '自由' ? height * (edit.cropHeight ?? edit.crop) : cw / aspect;
  return { width: cw, height: ch, left: (width - cw) * edit.x, top: (height - ch) * edit.y, fullWidth: width, fullHeight: height };
}

export function drawPreview(canvas: HTMLCanvasElement, img: HTMLImageElement, edit: Adjustments) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !img.naturalWidth) return;
  const scale = Math.min(1, 760 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const area = cropArea(w, h, edit);
  canvas.width = area.fullWidth;
  canvas.height = area.fullHeight;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  const angle = (edit.angle ?? 0) * Math.PI / 180;
  const zoom = Math.abs(Math.cos(angle)) + Math.abs(Math.sin(angle)) *
    Math.max(canvas.width / canvas.height, canvas.height / canvas.width);
  ctx.rotate(angle);
  ctx.scale(edit.flipH ? -zoom : zoom, edit.flipV ? -zoom : zoom);
  ctx.rotate(edit.turn * Math.PI / 2);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  const input = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const width = Math.max(1, Math.round(area.width));
  const height = Math.max(1, Math.round(area.height));
  const result = ctx.createImageData(width, height);
  const pixels = result.data;
  const gain = 2 ** edit.exposure;
  const bias = edit.brightness * 102;
  const sat = edit.filter === '黑白' ? 0 : edit.filter === '鲜明' ? edit.saturation * 1.45 : edit.saturation;
  const warmth = edit.warmth * 36 + (edit.filter === '冷调' ? -22 : edit.filter === '怀旧' ? 24 : 0);
  const contrast = edit.contrast * (edit.filter === '怀旧' ? 0.82 : edit.filter === '鲜明' ? 1.12 : 1);
  // Remap within an inset trapezoid. The phone uses Core Image for this step.
  const top = Math.max(0, edit.vertical) * 0.24;
  const bottom = Math.max(0, -edit.vertical) * 0.24;
  const left = Math.max(0, edit.horizontal) * 0.24;
  const right = Math.max(0, -edit.horizontal) * 0.24;
  for (let y = 0; y < height; y++) {
    const v = (y + area.top + 0.5) / area.fullHeight;
    const xInset = top * (1 - v) + bottom * v;
    for (let x = 0; x < width; x++) {
      const u = (x + area.left + 0.5) / area.fullWidth;
      const yInset = left * (1 - u) + right * u;
      const sx = Math.min(area.fullWidth - 1, Math.floor((xInset + u * (1 - 2 * xInset)) * area.fullWidth));
      const sy = Math.min(area.fullHeight - 1, Math.floor((yInset + v * (1 - 2 * yInset)) * area.fullHeight));
      const src = (sy * area.fullWidth + sx) * 4;
      const dst = (y * width + x) * 4;
      const gray = input[src] * 0.299 + input[src + 1] * 0.587 + input[src + 2] * 0.114;
      const tone = (edit.shadows ?? 0) * (1 - gray / 255) ** 2 + (edit.highlights ?? 0) * (gray / 255) ** 2;
      const vignette = (edit.vignette ?? 0) * ((u - 0.5) ** 2 + (v - 0.5) ** 2);
      for (let c = 0; c < 3; c++) {
        const color = (gray + (input[src + c] - gray) * sat) * gain;
        const sharp = sx && sx + 1 < area.fullWidth
          ? (edit.sharpness ?? 0) * (2 * input[src + c] - input[src + c - 4] - input[src + c + 4]) : 0;
        pixels[dst + c] = ((color - 128) * contrast + 128 + bias + (1 - c) * (sat === 0 ? 0 : warmth)
          + tone * 85 + sharp) * (1 - vignette);
      }
      pixels[dst + 3] = 255;
    }
  }
  canvas.width = width;
  canvas.height = height;
  ctx.putImageData(result, 0, 0);
}
