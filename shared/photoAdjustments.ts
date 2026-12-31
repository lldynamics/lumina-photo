// Keep the wire defaults in sync with iOS Adjustments. cropHeight is optional
// because a missing height follows the crop width for a free crop.
export const initialAdjustments = {
  turn: 0, exposure: 0, crop: 1, x: 0.5, y: 0.5, ratio: '原比例', filter: '原色',
  brightness: 0, contrast: 1, saturation: 1, warmth: 0, vertical: 0, horizontal: 0,
  flipH: false, flipV: false, angle: 0, highlights: 0, shadows: 0, sharpness: 0, vignette: 0,
};
