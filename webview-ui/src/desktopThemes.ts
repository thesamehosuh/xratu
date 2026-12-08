import type { CSSProperties } from 'react';
import type { DesktopAppearance } from '../../desktop/shared/appearance';
import { defaultDesktopPrefs, defaultWallpaperPrefs, type ThemePresetId, type WallpaperId } from '../../desktop/shared/workflow-contracts';
import obsidianMistUrl from '../../desktop/renderer/assets/wallpapers/obsidian-mist.jpg';
import sakuraHazeUrl from '../../desktop/renderer/assets/wallpapers/sakura-haze.jpg';
import nordicDuskUrl from '../../desktop/renderer/assets/wallpapers/nordic-dusk.jpg';
import velvetDuskUrl from '../../desktop/renderer/assets/wallpapers/velvet-dusk.jpg';
import amberGlowUrl from '../../desktop/renderer/assets/wallpapers/amber-glow.jpg';

export type BuiltinWallpaperId = Exclude<WallpaperId, 'none' | 'custom' | 'warm-linen'>;

export interface UnifiedThemePreset {
    id: Exclude<ThemePresetId, 'daylight'>;
    nameKey:
        | 'themeXratu'
        | 'themeSakura'
        | 'themeNordic'
        | 'themeViolet'
        | 'themeAmber';
    scheme: 'dark' | 'light';
    accent: DesktopAppearance['accent'];
    customAccent: string;
    /** Base canvas behind the wallpaper and tinted workbench surfaces. */
    canvas: string;
    wallpaper: BuiltinWallpaperId;
    wallpaperBlur: number;
    wallpaperOpacity: number;
    /** Preview swatch colors [canvas, primary glow, accent]. */
    swatches: readonly [string, string, string];
}

// Theme presets are dark-only for now; future light mode will pair with every preset
// rather than living as a separate preset card.
export const UNIFIED_THEMES: readonly UnifiedThemePreset[] = [
    {
        id: 'xratu',
        nameKey: 'themeXratu',
        scheme: 'dark',
        accent: 'teal',
        customAccent: '#14e3c8',
        canvas: '#090b0c',
        ...defaultWallpaperPrefs,
        swatches: ['#090b0c', '#133a35', '#14e3c8'],
    },
    {
        id: 'sakura',
        nameKey: 'themeSakura',
        scheme: 'dark',
        accent: 'rose',
        customAccent: '#f3a5bd',
        canvas: '#0b080a',
        wallpaper: 'sakura-haze',
        wallpaperBlur: 0,
        wallpaperOpacity: defaultWallpaperPrefs.wallpaperOpacity,
        swatches: ['#110b0f', '#5e2740', '#f3a5bd'],
    },
    {
        id: 'nordic',
        nameKey: 'themeNordic',
        scheme: 'dark',
        accent: 'blue',
        customAccent: '#93baff',
        canvas: '#080b10',
        wallpaper: 'nordic-dusk',
        wallpaperBlur: 0,
        wallpaperOpacity: defaultWallpaperPrefs.wallpaperOpacity,
        swatches: ['#0c1018', '#2b4772', '#93baff'],
    },
    {
        id: 'violet',
        nameKey: 'themeViolet',
        scheme: 'dark',
        accent: 'violet',
        customAccent: '#bda7ff',
        canvas: '#0a0810',
        wallpaper: 'velvet-dusk',
        wallpaperBlur: 0,
        wallpaperOpacity: defaultWallpaperPrefs.wallpaperOpacity,
        swatches: ['#100d18', '#44326e', '#bda7ff'],
    },
    {
        id: 'amber',
        nameKey: 'themeAmber',
        scheme: 'dark',
        accent: 'amber',
        customAccent: '#e7bf72',
        canvas: '#0d0a07',
        wallpaper: 'amber-glow',
        wallpaperBlur: 0,
        wallpaperOpacity: defaultWallpaperPrefs.wallpaperOpacity,
        swatches: ['#130f0a', '#5c3f1d', '#e7bf72'],
    },
] as const;

export const WALLPAPER_ASSETS: Record<BuiltinWallpaperId, { url: string; labelKey: UnifiedThemePreset['nameKey'] }> = {
    'obsidian-mist': { url: obsidianMistUrl, labelKey: 'themeXratu' },
    'sakura-haze': { url: sakuraHazeUrl, labelKey: 'themeSakura' },
    'nordic-dusk': { url: nordicDuskUrl, labelKey: 'themeNordic' },
    'velvet-dusk': { url: velvetDuskUrl, labelKey: 'themeViolet' },
    'amber-glow': { url: amberGlowUrl, labelKey: 'themeAmber' },
};

export function normalizeThemePresetId(id: ThemePresetId): UnifiedThemePreset['id'] {
    return id === 'daylight' ? 'xratu' : id;
}

export function normalizeWallpaperId(wallpaper: WallpaperId): Exclude<WallpaperId, 'warm-linen'> {
    return wallpaper === 'warm-linen' ? defaultDesktopPrefs.wallpaper as BuiltinWallpaperId : wallpaper;
}

export function getUnifiedTheme(id: ThemePresetId): UnifiedThemePreset {
    const normalized = normalizeThemePresetId(id);
    return UNIFIED_THEMES.find((theme) => theme.id === normalized) ?? UNIFIED_THEMES[0];
}

export function resolveWallpaperUrl(wallpaper: WallpaperId, customNonce = 0): string | null {
    const normalized = normalizeWallpaperId(wallpaper);
    if (normalized === 'none') return null;
    if (normalized === 'custom') return `xratu://app/user-wallpaper?v=${customNonce}`;
    return WALLPAPER_ASSETS[normalized]?.url ?? WALLPAPER_ASSETS['obsidian-mist'].url;
}

export function unifiedThemeStyle(
    themeId: ThemePresetId,
    _resolvedScheme: 'dark' | 'light',
    wallpaperBlur: number,
    wallpaperOpacity: number,
): CSSProperties {
    const theme = getUnifiedTheme(themeId);
    return {
        '--xratu-theme-canvas': theme.canvas,
        '--xratu-wallpaper-blur': `${Math.max(0, Math.min(48, wallpaperBlur))}px`,
        '--xratu-wallpaper-opacity': `${Math.max(0, Math.min(100, wallpaperOpacity)) / 100}`,
    } as CSSProperties;
}
