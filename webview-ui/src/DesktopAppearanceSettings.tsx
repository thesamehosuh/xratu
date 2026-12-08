import { Check, ImagePlus, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopAppearance } from '../../desktop/shared/appearance';
import type { Locale } from '../../desktop/shared/contracts';
import { defaultDesktopPrefs, defaultWallpaperPrefs, type DesktopPrefs, type ThemePresetId, type WallpaperId } from '../../desktop/shared/workflow-contracts';
import { strings } from '../../desktop/shared/strings';
import { ACCENTS, accentPalette, type AppearancePrefs } from './appearance';
import { runThemeRipple } from './components/motion/primitives';
import { Dropdown } from './components/Dropdown';
import { SettingsSegmented } from './components/SettingsControls';
import {
    normalizeThemePresetId,
    normalizeWallpaperId,
    UNIFIED_THEMES,
    WALLPAPER_ASSETS,
    type BuiltinWallpaperId,
} from './desktopThemes';
import { getLocale, t } from './i18n';

export function DesktopAppearanceSettings({
    language,
    prefs,
    defaults,
    desktopPrefs,
    customWallpaperNonce,
    onChangeAppearance,
    onUpdateDesktopPrefs,
    onChooseWallpaper,
    onRemoveWallpaper,
}: {
    language: Locale;
    prefs: DesktopAppearance;
    defaults: DesktopAppearance;
    desktopPrefs: DesktopPrefs;
    customWallpaperNonce: number;
    onChangeAppearance: (next: AppearancePrefs) => void;
    onUpdateDesktopPrefs: (patch: Partial<DesktopPrefs>) => Promise<void> | void;
    onChooseWallpaper: () => Promise<void>;
    onRemoveWallpaper: () => Promise<void>;
}) {
    const labels = strings[language];
    const [wallpaperBusy, setWallpaperBusy] = useState(false);
    const [hasStoredCustomWallpaper, setHasStoredCustomWallpaper] = useState(desktopPrefs.wallpaper === 'custom');
    const customColorRef = useRef<HTMLInputElement>(null);
    const prefsRef = useRef(prefs);
    prefsRef.current = prefs;
    const onChangeAppearanceRef = useRef(onChangeAppearance);
    onChangeAppearanceRef.current = onChangeAppearance;
    const customPreviewRafRef = useRef<number | null>(null);
    const customCommitTimerRef = useRef<number | null>(null);
    const pendingCustomHexRef = useRef<string | null>(null);
    const isRtl = getLocale() === 'fa';
    const activePresetId = normalizeThemePresetId(desktopPrefs.themePreset);
    const activeWallpaper = normalizeWallpaperId(desktopPrefs.wallpaper);

    const cancelPendingCustomColor = useCallback(() => {
        if (customPreviewRafRef.current !== null) {
            window.cancelAnimationFrame(customPreviewRafRef.current);
            customPreviewRafRef.current = null;
        }
        if (customCommitTimerRef.current !== null) {
            window.clearTimeout(customCommitTimerRef.current);
            customCommitTimerRef.current = null;
        }
        pendingCustomHexRef.current = null;
    }, []);

    const flushPendingCustomColor = useCallback(() => {
        const hex = pendingCustomHexRef.current;
        cancelPendingCustomColor();
        if (!hex) return;
        const latest = prefsRef.current;
        if (latest.accent === 'custom' && latest.customAccent === hex) return;
        onChangeAppearanceRef.current({ ...latest, accent: 'custom', customAccent: hex });
    }, [cancelPendingCustomColor]);

    const applyCustomColorPreview = useCallback((hex: string) => {
        const palette = accentPalette({ ...prefsRef.current, accent: 'custom', customAccent: hex });
        const appEl = document.querySelector<HTMLElement>('.desktop-app');
        const root = document.documentElement;
        if (appEl) {
            appEl.style.setProperty('--appearance-accent-dark', palette.dark);
            appEl.style.setProperty('--appearance-accent-strong', palette.strong);
            appEl.style.setProperty('--appearance-accent-ink', palette.ink);
            appEl.style.setProperty('--appearance-accent-light', palette.light);
        }
        root.style.setProperty('--surface-accent', palette.dark);
        root.style.setProperty('--xratu-accent', palette.dark);
        root.style.setProperty('--xratu-accent-strong', palette.strong);
        root.style.setProperty('--appearance-accent-dark', palette.dark);
        root.style.setProperty('--appearance-accent-strong', palette.strong);
        root.style.setProperty('--appearance-accent-ink', palette.ink);
        root.style.setProperty('--appearance-accent-light', palette.light);
    }, []);

    const handleCustomColorInput = useCallback((hex: string) => {
        pendingCustomHexRef.current = hex;
        if (customPreviewRafRef.current === null) {
            customPreviewRafRef.current = window.requestAnimationFrame(() => {
                customPreviewRafRef.current = null;
                const latestHex = pendingCustomHexRef.current;
                if (latestHex) applyCustomColorPreview(latestHex);
            });
        }
        if (customCommitTimerRef.current !== null) {
            window.clearTimeout(customCommitTimerRef.current);
        }
        customCommitTimerRef.current = window.setTimeout(() => {
            customCommitTimerRef.current = null;
            flushPendingCustomColor();
        }, 180);
    }, [applyCustomColorPreview, flushPendingCustomColor]);

    useEffect(() => {
        if (customColorRef.current && customColorRef.current.value !== prefs.customAccent) {
            customColorRef.current.value = prefs.customAccent;
        }
    }, [prefs.customAccent]);

    useEffect(() => () => {
        flushPendingCustomColor();
    }, [flushPendingCustomColor]);

    useEffect(() => {
        if (desktopPrefs.wallpaper === 'custom') {
            setHasStoredCustomWallpaper(true);
        }
        let alive = true;
        if (typeof fetch === 'function') {
            void fetch(`xratu://app/user-wallpaper?v=${customWallpaperNonce}`, { method: 'GET' })
                .then((res) => { if (alive) setHasStoredCustomWallpaper(res.ok); })
                .catch(() => undefined);
        }
        return () => { alive = false; };
    }, [customWallpaperNonce, desktopPrefs.wallpaper]);

    const set = <K extends keyof AppearancePrefs>(key: K, value: AppearancePrefs[K]) => {
        if (key === 'accent' && value !== 'custom') cancelPendingCustomColor();
        if (key === 'scheme') {
            runThemeRipple(() => onChangeAppearance({ ...prefs, [key]: value }));
            return;
        }
        onChangeAppearance({ ...prefs, [key]: value });
    };

    const applyUnifiedTheme = (themeId: ThemePresetId) => {
        const chosen = UNIFIED_THEMES.find((item) => item.id === themeId);
        if (!chosen) return;
        cancelPendingCustomColor();
        runThemeRipple(() => {
            onChangeAppearance({
                ...prefs,
                scheme: chosen.scheme,
                accent: chosen.accent,
                customAccent: chosen.customAccent,
            });
            void onUpdateDesktopPrefs({
                themePreset: chosen.id,
                wallpaper: chosen.wallpaper,
                wallpaperBlur: chosen.wallpaperBlur,
                wallpaperOpacity: chosen.wallpaperOpacity,
            });
        });
    };

    const handleReset = () => {
        cancelPendingCustomColor();
        onChangeAppearance({ ...defaults });
        void onUpdateDesktopPrefs({
            themePreset: defaultDesktopPrefs.themePreset,
            ...defaultWallpaperPrefs,
        });
    };

    const isDefault =
        Object.keys(defaults).every((key) => prefs[key as keyof DesktopAppearance] === defaults[key as keyof DesktopAppearance])
        && activePresetId === defaultDesktopPrefs.themePreset
        && activeWallpaper === defaultWallpaperPrefs.wallpaper
        && desktopPrefs.wallpaperBlur === defaultWallpaperPrefs.wallpaperBlur
        && desktopPrefs.wallpaperOpacity === defaultWallpaperPrefs.wallpaperOpacity;

    const presetSwatches = useMemo(
        () => (Object.entries(ACCENTS) as Array<[keyof typeof ACCENTS, typeof ACCENTS[keyof typeof ACCENTS]]>).map(([value, accent]) => {
            const swatch = accentPalette({ ...prefsRef.current, accent: value, saturation: prefs.saturation });
            return { value, label: accent.label, dark: swatch.dark, ink: swatch.ink };
        }),
        [prefs.saturation],
    );
    const accentChoices = useMemo(
        () => [...presetSwatches.map((item) => item.value), 'custom'] as AppearancePrefs['accent'][],
        [presetSwatches],
    );
    const numberOptions = (values: number[]) => values.map((value) => ({ value: String(value), label: `${value} px` }));
    const builtinWallpapers = Object.keys(WALLPAPER_ASSETS) as BuiltinWallpaperId[];

    const selectWallpaper = (next: WallpaperId) => {
        void onUpdateDesktopPrefs({ wallpaper: next });
    };

    return (
        <section className="settings-page preferences-page desktop-appearance-studio">
            <div className="settings-scroll">
                {/* 1. Unified Themes */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{labels.appearanceUnifiedThemes}</h3>
                        <button
                            type="button"
                            className="settings-ghost-action appearance-reset"
                            disabled={isDefault}
                            onClick={handleReset}
                        >
                            <RotateCcw size={13} />
                            <span>{t('appearanceReset')}</span>
                        </button>
                    </div>
                    <div className="desktop-theme-gallery" role="radiogroup" aria-label={labels.appearanceUnifiedThemes}>
                        {UNIFIED_THEMES.map((theme) => {
                            // Changing the accent color counts as custom rather than overriding a preset.
                            const selected = activePresetId === theme.id && prefs.accent === theme.accent;
                            const thumb = WALLPAPER_ASSETS[theme.wallpaper].url;
                            return (
                                <button
                                    key={theme.id}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    className={`desktop-theme-card${selected ? ' active' : ''}`}
                                    onClick={() => applyUnifiedTheme(theme.id)}
                                >
                                    <span className="desktop-theme-preview" aria-hidden="true">
                                        <img src={thumb} alt="" className="desktop-theme-preview-img" />
                                        <span
                                            className="desktop-theme-preview-ui"
                                            style={{ backgroundColor: 'rgba(16,17,19,0.58)' }}
                                        >
                                            <span
                                                className="desktop-theme-preview-bubble"
                                                style={{ backgroundColor: theme.swatches[2] }}
                                            />
                                            <span
                                                className="desktop-theme-preview-line"
                                                style={{ backgroundColor: 'rgba(255,255,255,0.26)' }}
                                            />
                                        </span>
                                    </span>
                                    <span className="desktop-theme-card-foot">
                                        <span className="desktop-theme-dots" aria-hidden="true">
                                            {theme.swatches.map((hex, idx) => (
                                                <span key={idx} style={{ backgroundColor: hex }} />
                                            ))}
                                        </span>
                                        <span className="desktop-theme-name">{labels[theme.nameKey]}</span>
                                        {selected && <Check size={13} className="desktop-theme-check" aria-hidden="true" />}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </section>

                {/* 2. Accent + Contrast & Saturation (space reserved here for future light/dark color mode control) */}
                <section className="settings-card preference-section">
                    <div className="preference-group xratu-settings-card">
                        <div className="settings-nav-row appearance-control appearance-accent-row">
                            <div className="settings-nav-main">
                                <strong>{t('appearanceAccent')}</strong>
                            </div>
                            <div
                                id="appearance-accent"
                                className="appearance-accent-options"
                                role="radiogroup"
                                aria-label={t('appearanceAccent')}
                                onKeyDown={(event) => {
                                    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
                                    event.preventDefault();
                                    const index = accentChoices.indexOf(prefs.accent);
                                    const forward = event.key === 'ArrowDown' || event.key === (isRtl ? 'ArrowLeft' : 'ArrowRight');
                                    const next = event.key === 'Home'
                                        ? 0
                                        : event.key === 'End'
                                            ? accentChoices.length - 1
                                            : (index + (forward ? 1 : -1) + accentChoices.length) % accentChoices.length;
                                    set('accent', accentChoices[next]);
                                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
                                }}
                            >
                                {presetSwatches.map((swatch) => (
                                    <button
                                        key={swatch.value}
                                        type="button"
                                        className="appearance-swatch"
                                        role="radio"
                                        aria-checked={prefs.accent === swatch.value}
                                        aria-label={t(swatch.label)}
                                        title={t(swatch.label)}
                                        tabIndex={prefs.accent === swatch.value ? 0 : -1}
                                        style={{ backgroundColor: swatch.dark, color: swatch.ink }}
                                        onClick={() => set('accent', swatch.value)}
                                    >
                                        {prefs.accent === swatch.value && <Check size={13} aria-hidden="true" />}
                                    </button>
                                ))}
                                <button
                                    type="button"
                                    className="appearance-swatch appearance-custom-swatch"
                                    role="radio"
                                    aria-checked={prefs.accent === 'custom'}
                                    aria-label={t('appearanceCustomAccent')}
                                    title={t('appearanceCustomAccent')}
                                    tabIndex={prefs.accent === 'custom' ? 0 : -1}
                                    onClick={() => {
                                        set('accent', 'custom');
                                        customColorRef.current?.click();
                                    }}
                                >
                                    <Plus size={13} aria-hidden="true" />
                                </button>
                                <input
                                    ref={customColorRef}
                                    tabIndex={-1}
                                    type="color"
                                    className="appearance-color-input"
                                    aria-label={t('appearanceCustomColor')}
                                    defaultValue={prefs.customAccent}
                                    onChange={(event) => handleCustomColorInput(event.target.value)}
                                    onBlur={flushPendingCustomColor}
                                />
                            </div>
                        </div>

                        <div className="settings-nav-row appearance-control">
                            <label className="settings-nav-main" htmlFor="appearance-saturation">
                                <strong>{t('appearanceSaturation')}</strong>
                            </label>
                            <div className="appearance-range">
                                <input
                                    id="appearance-saturation"
                                    type="range"
                                    min={0}
                                    max={150}
                                    step={1}
                                    value={prefs.saturation}
                                    onChange={(event) => set('saturation', Number(event.target.value))}
                                />
                                <output dir="ltr" htmlFor="appearance-saturation">{prefs.saturation}%</output>
                            </div>
                        </div>

                        {(() => {
                            const contrastValue = Math.round((prefs.darkContrast + prefs.lightContrast) / 2);
                            return (
                                <div className="settings-nav-row appearance-control">
                                    <label className="settings-nav-main" htmlFor="appearance-contrast">
                                        <strong>{t('appearanceContrast')}</strong>
                                    </label>
                                    <div className="appearance-range">
                                        <input
                                            id="appearance-contrast"
                                            type="range"
                                            min={0}
                                            max={150}
                                            step={1}
                                            value={contrastValue}
                                            onChange={(event) => {
                                                const next = Number(event.target.value);
                                                onChangeAppearance({ ...prefs, darkContrast: next, lightContrast: next });
                                            }}
                                        />
                                        <output dir="ltr" htmlFor="appearance-contrast">{contrastValue}%</output>
                                    </div>
                                </div>
                            );
                        })()}
                    </div>
                </section>

                {/* 3. Ambient Background Image (borderless gallery) + Blur & Opacity */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{labels.appearanceWallpaperSection}</h3>
                        <div className="desktop-wallpaper-head-actions">
                            <button
                                type="button"
                                className="settings-ghost-action"
                                disabled={wallpaperBusy}
                                onClick={() => {
                                    setWallpaperBusy(true);
                                    void onChooseWallpaper().finally(() => setWallpaperBusy(false));
                                }}
                            >
                                <ImagePlus size={13} />
                                <span>{labels.chooseWallpaperBtn}</span>
                            </button>
                            {(hasStoredCustomWallpaper || desktopPrefs.wallpaper === 'custom') && (
                                <button
                                    type="button"
                                    className="settings-ghost-action"
                                    disabled={wallpaperBusy}
                                    onClick={() => {
                                        setWallpaperBusy(true);
                                        void onRemoveWallpaper().finally(() => {
                                            setHasStoredCustomWallpaper(false);
                                            setWallpaperBusy(false);
                                        });
                                    }}
                                >
                                    <Trash2 size={13} />
                                    <span>{labels.removeWallpaperBtn}</span>
                                </button>
                            )}
                        </div>
                    </div>
                    <div className="desktop-wallpaper-card">
                        <div className="desktop-wallpaper-grid" role="radiogroup" aria-label={labels.appearanceWallpaperSection}>
                            <button
                                type="button"
                                role="radio"
                                aria-checked={activeWallpaper === 'none'}
                                className={`desktop-wallpaper-tile is-none${activeWallpaper === 'none' ? ' active' : ''}`}
                                onClick={() => selectWallpaper('none')}
                            >
                                <span className="desktop-wallpaper-thumb is-none" aria-hidden="true" />
                                <span className="desktop-wallpaper-label">{labels.appearanceWallpaperNone}</span>
                            </button>
                            {builtinWallpapers.map((id) => {
                                const asset = WALLPAPER_ASSETS[id];
                                const active = activeWallpaper === id;
                                return (
                                    <button
                                        key={id}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        className={`desktop-wallpaper-tile${active ? ' active' : ''}`}
                                        onClick={() => selectWallpaper(id)}
                                    >
                                        <span className="desktop-wallpaper-thumb" aria-hidden="true">
                                            <img src={asset.url} alt="" />
                                        </span>
                                        <span className="desktop-wallpaper-label">{labels[asset.labelKey]}</span>
                                    </button>
                                );
                            })}
                            {(hasStoredCustomWallpaper || desktopPrefs.wallpaper === 'custom') && (
                                <button
                                    type="button"
                                    role="radio"
                                    aria-checked={desktopPrefs.wallpaper === 'custom'}
                                    className={`desktop-wallpaper-tile${desktopPrefs.wallpaper === 'custom' ? ' active' : ''}`}
                                    onClick={() => selectWallpaper('custom')}
                                >
                                    <span className="desktop-wallpaper-thumb" aria-hidden="true">
                                        <img src={`xratu://app/user-wallpaper?v=${customWallpaperNonce}`} alt="" />
                                    </span>
                                    <span className="desktop-wallpaper-label">{labels.appearanceWallpaperCustom}</span>
                                </button>
                            )}
                        </div>

                        {desktopPrefs.wallpaper !== 'none' && (
                            <div className="preference-group xratu-settings-card desktop-wallpaper-sliders">
                                <div className="settings-nav-row appearance-control">
                                    <label className="settings-nav-main" htmlFor="appearance-wallpaper-blur">
                                        <strong>{labels.appearanceWallpaperBlur}</strong>
                                    </label>
                                    <div className="appearance-range">
                                        <input
                                            id="appearance-wallpaper-blur"
                                            type="range"
                                            min={0}
                                            max={48}
                                            step={1}
                                            value={desktopPrefs.wallpaperBlur}
                                            onChange={(e) => void onUpdateDesktopPrefs({ wallpaperBlur: Number(e.target.value) })}
                                        />
                                        <output dir="ltr" htmlFor="appearance-wallpaper-blur">{desktopPrefs.wallpaperBlur}px</output>
                                    </div>
                                </div>
                                <div className="settings-nav-row appearance-control">
                                    <label className="settings-nav-main" htmlFor="appearance-wallpaper-opacity">
                                        <strong>{labels.appearanceWallpaperOpacity}</strong>
                                    </label>
                                    <div className="appearance-range">
                                        <input
                                            id="appearance-wallpaper-opacity"
                                            type="range"
                                            min={0}
                                            max={100}
                                            step={1}
                                            value={desktopPrefs.wallpaperOpacity}
                                            onChange={(e) => void onUpdateDesktopPrefs({ wallpaperOpacity: Number(e.target.value) })}
                                        />
                                        <output dir="ltr" htmlFor="appearance-wallpaper-opacity">{desktopPrefs.wallpaperOpacity}%</output>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                </section>

                {/* 4. Interface Typography & Motion (Chat text/code/width moved to Chat settings) */}
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <h3>{t('appearanceTypography')}</h3>
                    </div>
                    <div className="preference-group xratu-settings-card appearance-controls">
                        <div className="settings-nav-row appearance-control">
                            <label className="settings-nav-main" htmlFor="appearance-font">
                                <strong>{t('appearanceFont')}</strong>
                            </label>
                            <Dropdown
                                id="appearance-font"
                                label={t('appearanceFont')}
                                value={prefs.font}
                                options={[
                                    { value: 'interface', label: t('appearanceInterfaceFont') },
                                    { value: 'editor', label: labels.appearanceMonospaceFont },
                                ]}
                                onChange={(value) => set('font', value as AppearancePrefs['font'])}
                            />
                        </div>
                        <div className="settings-nav-row appearance-control">
                            <label className="settings-nav-main" htmlFor="appearance-interface-size">
                                <strong>{t('appearanceInterfaceSize')}</strong>
                            </label>
                            <Dropdown
                                id="appearance-interface-size"
                                label={t('appearanceInterfaceSize')}
                                value={String(prefs.interfaceSize)}
                                options={numberOptions([12, 14, 16, 18])}
                                onChange={(value) => set('interfaceSize', Number(value) as AppearancePrefs['interfaceSize'])}
                            />
                        </div>
                        <div className="settings-nav-row appearance-control">
                            <div className="settings-nav-main">
                                <strong>{t('appearanceDensity')}</strong>
                            </div>
                            <SettingsSegmented<'comfortable' | 'compact'>
                                label={t('appearanceDensity')}
                                value={prefs.density}
                                options={[
                                    { value: 'comfortable', label: t('appearanceComfortable') },
                                    { value: 'compact', label: t('appearanceCompact') },
                                ]}
                                onChange={(val) => set('density', val)}
                            />
                        </div>
                        <div className="settings-nav-row appearance-control">
                            <div className="settings-nav-main">
                                <strong>{t('appearanceMotion')}</strong>
                            </div>
                            <SettingsSegmented<'system' | 'reduced'>
                                label={t('appearanceMotion')}
                                value={prefs.motion}
                                options={[
                                    { value: 'system', label: t('appearanceSystemMotion') },
                                    { value: 'reduced', label: t('appearanceReducedMotion') },
                                ]}
                                onChange={(val) => set('motion', val)}
                            />
                        </div>
                    </div>
                </section>
            </div>
        </section>
    );
}
