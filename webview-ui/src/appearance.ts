import type { CSSProperties } from 'react';

import { type AppearancePrefs } from '../../src/appearancePrefs';
export { type AppearancePrefs, DEFAULT_APPEARANCE, readAppearance } from '../../src/appearancePrefs';

export const ACCENTS = {
    teal: { dark: '#14e3c8', strong: '#2af0d6', ink: '#042a25', light: '#0a7e78', label: 'appearanceTeal' },
    blue: { dark: '#93baff', strong: '#bad0ff', ink: '#10213d', light: '#2563eb', label: 'appearanceBlue' },
    violet: { dark: '#bda7ff', strong: '#d4c4ff', ink: '#24153f', light: '#6d28d9', label: 'appearanceViolet' },
    amber: { dark: '#e7bf72', strong: '#f5d598', ink: '#322305', light: '#c25700', label: 'appearanceAmber' },
    rose: { dark: '#f3a5bd', strong: '#ffc1d2', ink: '#3a1422', light: '#d1245e', label: 'appearanceRose' },
    neutral: { dark: '#c4c9d2', strong: '#dce0e7', ink: '#20242b', light: '#3f3f46', label: 'appearanceNeutral' },
    white: { dark: '#eeeeee', strong: '#ffffff', ink: '#171717', light: '#18181b', label: 'appearanceWhite' },
    graphite: { dark: '#a0a0a0', strong: '#c2c2c2', ink: '#171717', light: '#52525b', label: 'appearanceGraphite' },
} as const;


function rgb(hex: string): number[] { return [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255); }
function hex(channels: number[]): string { return '#' + channels.map(value => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, '0')).join(''); }
function luminance(color: string): number { const c = rgb(color).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; }
function contrast(a: string, b: string): number { const x = luminance(a), y = luminance(b); return (Math.max(x,y) + .05) / (Math.min(x,y) + .05); }
function mix(color: string, target: string, amount: number): string { const end = rgb(target); return hex(rgb(color).map((c,i) => c * (1 - amount) + end[i] * amount)); }
function readable(color: string, canvas: string, target: string): string {
    for (let step = 0; step <= 100; step++) {
        const candidate = mix(color, target, step / 100);
        if (contrast(candidate, canvas) >= 4.5) return candidate;
    }
    return target;
}
function saturate(color: string, percent: number): string {
    if (percent === 100) return color;
    const c = rgb(color), max = Math.max(...c), min = Math.min(...c);
    let light = (max + min) / 2;
    if (max === min) return color;
    const delta = max - min;
    const baseSat = delta / (1 - Math.abs(2 * light - 1));
    const boosted = baseSat * (percent / 100);
    const saturation = Math.min(1, boosted);
    if (boosted > 1) {
        const pull = Math.min(0.4, (boosted - 1) * 0.35);
        light = light + (0.5 - light) * pull;
    }
    let hue = max === c[0] ? (c[1] - c[2]) / delta : max === c[1] ? (c[2] - c[0]) / delta + 2 : (c[0] - c[1]) / delta + 4;
    hue = (hue / 6 + 1) % 1;
    const chroma = (1 - Math.abs(2 * light - 1)) * saturation, x = chroma * (1 - Math.abs(hue * 6 % 2 - 1)), m = light - chroma / 2;
    const channels = hue < 1/6 ? [chroma,x,0] : hue < 2/6 ? [x,chroma,0] : hue < 3/6 ? [0,chroma,x] : hue < 4/6 ? [0,x,chroma] : hue < 5/6 ? [x,0,chroma] : [chroma,0,x];
    return hex(channels.map(value => value + m));
}

/** Keep accent text and filled action labels readable, including custom colors. */
export function accentPalette(prefs: AppearancePrefs): { dark: string; strong: string; light: string; ink: string } {
    // New 100% saturation maps to the previous 120% level for richer default accents.
    const effectiveSaturation = Math.max(0, prefs.saturation) * 1.2;
    const source = prefs.accent === 'custom' ? prefs.customAccent : ACCENTS[prefs.accent].dark;
    const dark = readable(saturate(source, effectiveSaturation), '#181818', '#ffffff');
    const light = readable(saturate(prefs.accent === 'custom' ? source : ACCENTS[prefs.accent].light, effectiveSaturation), '#ffffff', '#000000');
    const ink = contrast(dark, '#111111') >= contrast(dark, '#ffffff') ? '#111111' : '#ffffff';
    const strong = readable(mix(dark, '#ffffff', .15), ink, ink === '#111111' ? '#ffffff' : '#000000');
    return { dark, strong, light, ink };
}

export function appearanceStyle(prefs: AppearancePrefs, themeOnly = false): CSSProperties {
    const accent = accentPalette(prefs);
    const darkC = Math.max(0, Math.min(150, prefs.darkContrast));
    const lightC = Math.max(0, Math.min(150, prefs.lightContrast));
    const effectiveDarkC = Math.min(100, darkC);
    // Keep light elements dark & calm through 0-100%, then ramp strongly across the 100-150% headroom.
    const effectiveLightC = lightC <= 100
        ? 0
        : Math.round(((lightC - 100) / 50) * 100);
    const darkLineAlpha = (darkC <= 100
        ? 0.04 + (darkC / 100) * 0.105
        : 0.145 + ((darkC - 100) / 50) * 0.135
    ).toFixed(3);
    const darkQuietLineAlpha = (darkC <= 100
        ? 0.025 + (darkC / 100) * 0.065
        : 0.09 + ((darkC - 100) / 50) * 0.11
    ).toFixed(3);
    const darkCardAlpha = (darkC <= 100
        ? 2.0 + (darkC / 100) * 1.6
        : 3.6 + ((darkC - 100) / 50) * 4.4
    ).toFixed(2);
    const lightLineAlpha = (lightC <= 100
        ? 0.065 + (lightC / 100) * 0.045
        : 0.11 + ((lightC - 100) / 50) * 0.14
    ).toFixed(3);
    const lightQuietLineAlpha = (lightC <= 100
        ? 0.04 + (lightC / 100) * 0.03
        : 0.07 + ((lightC - 100) / 50) * 0.11
    ).toFixed(3);
    return {
        '--appearance-dark-contrast': `${effectiveDarkC}%`,
        '--appearance-light-contrast': `${effectiveLightC}%`,
        '--appearance-dark-line-alpha': darkLineAlpha,
        '--appearance-dark-quiet-line-alpha': darkQuietLineAlpha,
        '--appearance-dark-card-mix': `${darkCardAlpha}%`,
        '--appearance-light-line-alpha': lightLineAlpha,
        '--appearance-light-quiet-line-alpha': lightQuietLineAlpha,
        '--interface-size': `${prefs.interfaceSize}px`,
        '--xratu-fs-base': `${prefs.interfaceSize}px`,
        '--xratu-fs-md': `${prefs.interfaceSize}px`,
        '--xratu-fs-sm': `${Math.max(11, prefs.interfaceSize - 1)}px`,
        '--xratu-fs-xs': `${Math.max(10, prefs.interfaceSize - 2)}px`,
        '--xratu-fs-lg': `${prefs.interfaceSize + 2}px`,
        '--appearance-accent-dark': accent.dark,
        '--appearance-accent-strong': accent.strong,
        '--appearance-accent-ink': accent.ink,
        '--appearance-accent-light': accent.light,
        '--xratu-font-ui': prefs.font === 'editor' ? 'var(--vscode-editor-font-family, monospace), \"Xratu UI\"' : undefined,
        ...(!themeOnly ? {
        '--xratu-fs-prose': `${prefs.textSize}px`,
        '--xratu-fs-code': `${prefs.codeSize}px`,
        '--conversation-width': `${{ compact: 720, standard: 880, wide: 1080 }[prefs.width]}px`,
        '--conversation-font': prefs.font === 'editor' ? 'var(--vscode-editor-font-family, monospace), Vazirmatn' : 'var(--xratu-font-ui)',
        } : {}),
    } as CSSProperties;
}
