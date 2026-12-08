import { Bot } from 'lucide-react';
import type { Locale } from '../../../desktop/shared/contracts';
import type { DesktopEngineId } from '../../../desktop/shared/orchestration-contracts';
import { ProviderIcon } from './ProviderIcon';
import { XratuLogo } from './XratuLogo';

export type SubagentAvatarTone =
    | 'running'
    | 'queued'
    | 'stopping'
    | 'waiting'
    | 'complete'
    | 'stopped'
    | 'failed'
    | 'ready';

export interface SubagentAvatarItem {
    id?: string;
    engineId?: DesktopEngineId;
    model?: string;
    title?: string;
    tone?: SubagentAvatarTone;
}

const ENGINE_LABELS: Record<DesktopEngineId, string> = {
    xratu: 'Xratu',
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    antigravity: 'Antigravity',
};

export function subagentEngineLabel(engineId?: DesktopEngineId): string {
    return ENGINE_LABELS[engineId ?? 'xratu'] ?? 'Xratu';
}

/**
 * Single circular engine avatar modeled after T3 Code's SubagentAvatar and
 * Magic UI's AvatarCircles: flat 2D circular emblem displaying the child's
 * runtime engine (Xratu, Claude Code, Codex, OpenCode, Antigravity) with an
 * optional corner status dot.
 */
export function SubagentAvatar({
    engineId,
    tone,
    size = 'md',
    title,
    className,
}: {
    engineId?: DesktopEngineId;
    tone?: SubagentAvatarTone;
    size?: 'xs' | 'sm' | 'md';
    title?: string;
    className?: string;
}) {
    const resolved: DesktopEngineId = engineId ?? 'xratu';
    const label = subagentEngineLabel(resolved);
    const iconPx = size === 'xs' ? 10 : size === 'sm' ? 12 : 13;

    return (
        <span
            className={`xratu-agent-avatar is-${size}${className ? ` ${className}` : ''}`}
            data-engine={resolved}
            title={title ?? label}
            aria-hidden="true"
        >
            <span className="xratu-agent-avatar-glyph">
                {resolved === 'xratu' ? (
                    <XratuLogo size={iconPx} />
                ) : resolved === 'claude' || resolved === 'codex' || resolved === 'opencode' || resolved === 'antigravity' ? (
                    <ProviderIcon id={resolved} label={label} />
                ) : (
                    <Bot size={iconPx} />
                )}
            </span>
            {tone && <span className="xratu-agent-avatar-dot" data-tone={tone} />}
        </span>
    );
}

/**
 * Magic UI AvatarCircles adapted for Xratu's multi-engine subagents (matching
 * T3 Code's V2SubagentGroup stacked engine avatars): renders overlapping flat
 * 2D engine circles in logical reading order (LTR & FA RTL) with a circular
 * `+N` overflow counter when more subagents are present than `maxVisible`.
 */
export function SubagentAvatarCircles({
    items,
    maxVisible = 3,
    totalCount,
    size = 'md',
    language = 'en',
    showSingleStatus = false,
    className,
}: {
    items: readonly SubagentAvatarItem[];
    maxVisible?: number;
    totalCount?: number;
    size?: 'xs' | 'sm' | 'md';
    language?: Locale;
    showSingleStatus?: boolean;
    className?: string;
}) {
    if (items.length === 0) return null;
    const total = Math.max(items.length, totalCount ?? 0);
    const visible = items.slice(0, maxVisible);
    const overflow = Math.max(0, total - visible.length);
    const formattedOverflow = overflow > 0
        ? `+${new Intl.NumberFormat(language).format(overflow)}`
        : '';

    return (
        <span
            className={`xratu-avatar-circles is-${size}${className ? ` ${className}` : ''}`}
            aria-hidden="true"
        >
            {visible.map((item, idx) => {
                const label = subagentEngineLabel(item.engineId);
                const tip = item.title ? `${item.title} · ${label}` : label;
                return (
                    <SubagentAvatar
                        key={item.id ?? `${item.engineId ?? 'xratu'}-${idx}`}
                        engineId={item.engineId}
                        tone={showSingleStatus && total === 1 ? item.tone : undefined}
                        size={size}
                        title={tip}
                    />
                );
            })}
            {overflow > 0 && (
                <span className={`xratu-avatar-overflow is-${size}`} dir="ltr">
                    {formattedOverflow}
                </span>
            )}
        </span>
    );
}
