import { debugFallback } from './debug';
export type ThemeMode = 'system' | 'light' | 'paper' | 'dark' | 'oled';
export type ResolvedTheme = 'light' | 'paper' | 'dark' | 'oled';
export type TileCornerStyle = 'rounded' | 'sharp';
export type MapBasemapMode = 'offline' | 'osm' | 'carto-dark' | 'custom';
export type SlideshowIntervalSec = 3 | 5 | 8 | 15;
export type TimelineGranularity = 'year' | 'month' | 'day';
export type VideoQualityPreference = 'original' | '1080' | '720';

export interface UserPreferences {
  themeMode: ThemeMode;
  tileStyle: TileCornerStyle;
  ambientLightbox: boolean;
  mapBasemap: MapBasemapMode;
  mapCustomTileUrl: string;
  slideshowIntervalSec: SlideshowIntervalSec;
  showFaceBoxesDefault: boolean;
  timelineGranularity: TimelineGranularity;
  defaultVideoQuality: VideoQualityPreference;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  themeMode: 'system',
  tileStyle: 'rounded',
  ambientLightbox: true,
  mapBasemap: 'offline',
  mapCustomTileUrl: '',
  slideshowIntervalSec: 5,
  showFaceBoxesDefault: false,
  timelineGranularity: 'month',
  defaultVideoQuality: 'original',
};

const STORAGE_KEY = 'lumina_prefs_v1';
const LEGACY_DARK_KEY = 'lumina_dark';

export function validateTileUrlTemplate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (
    !trimmed.includes('{z}') ||
    !trimmed.includes('{x}') ||
    !trimmed.includes('{y}')
  ) {
    return null;
  }
  try {
    const sample = trimmed
      .replaceAll('{z}', '1')
      .replaceAll('{x}', '0')
      .replaceAll('{y}', '0')
      .replaceAll('{s}', 'a');
    const u = new URL(sample);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function resolveTheme(
  themeMode: ThemeMode,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (themeMode === 'system') return systemPrefersDark ? 'dark' : 'light';
  return themeMode;
}

export function resolveThemeIsDark(
  themeMode: ThemeMode,
  systemPrefersDark: boolean,
): boolean {
  const resolved = resolveTheme(themeMode, systemPrefersDark);
  return resolved === 'dark' || resolved === 'oled';
}

export function resolveThemeColor(resolved: ResolvedTheme): string {
  switch (resolved) {
    case 'oled':
      return '#000000';
    case 'dark':
      return '#0f1115';
    case 'paper':
      return '#faf8f4';
    default:
      return '#ffffff';
  }
}

export function normalizeUserPreferences(
  raw: Partial<UserPreferences> | null | undefined,
): UserPreferences {
  const themeMode: ThemeMode =
    raw?.themeMode === 'light' ||
    raw?.themeMode === 'paper' ||
    raw?.themeMode === 'dark' ||
    raw?.themeMode === 'oled' ||
    raw?.themeMode === 'system'
      ? raw.themeMode
      : DEFAULT_USER_PREFERENCES.themeMode;

  const tileStyle: TileCornerStyle =
    raw?.tileStyle === 'sharp' || raw?.tileStyle === 'rounded'
      ? raw.tileStyle
      : DEFAULT_USER_PREFERENCES.tileStyle;

  const ambientLightbox =
    typeof raw?.ambientLightbox === 'boolean'
      ? raw.ambientLightbox
      : DEFAULT_USER_PREFERENCES.ambientLightbox;

  const mapCustomTileUrl =
    typeof raw?.mapCustomTileUrl === 'string'
      ? raw.mapCustomTileUrl.trim()
      : '';

  let mapBasemap: MapBasemapMode =
    raw?.mapBasemap === 'offline' ||
    raw?.mapBasemap === 'osm' ||
    raw?.mapBasemap === 'carto-dark' ||
    raw?.mapBasemap === 'custom'
      ? raw.mapBasemap
      : DEFAULT_USER_PREFERENCES.mapBasemap;

  if (mapBasemap === 'custom' && !validateTileUrlTemplate(mapCustomTileUrl)) {
    mapBasemap = 'offline';
  }

  const slideshowIntervalSec: SlideshowIntervalSec =
    raw?.slideshowIntervalSec === 3 ||
    raw?.slideshowIntervalSec === 5 ||
    raw?.slideshowIntervalSec === 8 ||
    raw?.slideshowIntervalSec === 15
      ? raw.slideshowIntervalSec
      : DEFAULT_USER_PREFERENCES.slideshowIntervalSec;

  const showFaceBoxesDefault = Boolean(raw?.showFaceBoxesDefault);

  const timelineGranularity: TimelineGranularity =
    raw?.timelineGranularity === 'year' ||
    raw?.timelineGranularity === 'month' ||
    raw?.timelineGranularity === 'day'
      ? raw.timelineGranularity
      : DEFAULT_USER_PREFERENCES.timelineGranularity;

  const defaultVideoQuality: VideoQualityPreference =
    raw?.defaultVideoQuality === 'original' ||
    raw?.defaultVideoQuality === '1080' ||
    raw?.defaultVideoQuality === '720'
      ? raw.defaultVideoQuality
      : DEFAULT_USER_PREFERENCES.defaultVideoQuality;

  return {
    themeMode,
    tileStyle,
    ambientLightbox,
    mapBasemap,
    mapCustomTileUrl,
    slideshowIntervalSec,
    showFaceBoxesDefault,
    timelineGranularity,
    defaultVideoQuality,
  };
}

export function loadUserPreferences(): UserPreferences {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<UserPreferences>;
      return normalizeUserPreferences(parsed);
    }
    const legacyDark = localStorage.getItem(LEGACY_DARK_KEY);
    if (legacyDark === '1' || legacyDark === '0') {
      return {
        ...DEFAULT_USER_PREFERENCES,
        themeMode: legacyDark === '1' ? 'dark' : 'light',
      };
    }
  } catch {
    // ignore storage errors
    debugFallback('preferences.loadPreferences');
  }
  return { ...DEFAULT_USER_PREFERENCES };
}

export function saveUserPreferences(prefs: UserPreferences): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    if (prefs.themeMode === 'dark' || prefs.themeMode === 'oled') {
      localStorage.setItem(LEGACY_DARK_KEY, '1');
    } else if (prefs.themeMode === 'light' || prefs.themeMode === 'paper') {
      localStorage.setItem(LEGACY_DARK_KEY, '0');
    } else {
      localStorage.removeItem(LEGACY_DARK_KEY);
    }
  } catch {
    // ignore storage errors
    debugFallback('preferences.savePreferences');
  }
}

type MapPreferences = Pick<UserPreferences, 'mapBasemap' | 'mapCustomTileUrl'>;

export function loadMapPreferences(owner: string | null): MapPreferences {
  let saved: Partial<MapPreferences> | undefined;
  try {
    const raw = owner ? localStorage.getItem(STORAGE_KEY + '.map.' + owner) : null;
    if (raw) saved = JSON.parse(raw);
  } catch { /* Keep the offline default when browser storage is unavailable. */ debugFallback('preferences.loadMap'); }
  const { mapBasemap, mapCustomTileUrl } = normalizeUserPreferences(saved);
  return { mapBasemap, mapCustomTileUrl };
}

export function saveMapPreferences(owner: string, prefs: MapPreferences): void {
  try { localStorage.setItem(STORAGE_KEY + '.map.' + owner, JSON.stringify(prefs)); }
  catch { /* Browser storage is optional. */ debugFallback('preferences.saveMap'); }
}
