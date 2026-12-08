// Adapted from T3 Code linuxSecretStorage.ts at e668e61 (MIT).
const nativeDesktops = new Set(['Deepin', 'GNOME', 'KDE', 'Pantheon', 'UKUI', 'Unity', 'X-Cinnamon', 'XFCE']);
const tilingDesktops = new Set(['hyprland', 'sway', 'niri', 'river', 'i3', 'bspwm', 'awesome', 'qtile', 'dwm']);

export function needsLinuxKeyringSwitch(desktop: string | undefined): boolean {
    for (const name of desktop?.split(':') ?? []) {
        const value = name.trim();
        if (nativeDesktops.has(value)) return false;
        if (value === 'LXQt') break;
    }
    return true;
}

export function isLinuxTilingDesktop(env: Readonly<Record<string, string | undefined>>): boolean {
    const raw = (env.XDG_CURRENT_DESKTOP?.trim() || env.XDG_SESSION_DESKTOP?.trim() || '');
    return raw.split(':').some((token) => tilingDesktops.has(token.trim().toLowerCase()));
}
