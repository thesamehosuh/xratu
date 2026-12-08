export interface SidebarOrderItem {
    key: string;
    pinned: boolean;
}

export type SidebarDropTarget = { key: string; pos: 'before' | 'after' } | 'pin-top';

export function compareSettledThreads(a: { settledAt?: number; updatedAt: number; id: string }, b: { settledAt?: number; updatedAt: number; id: string }): number {
    return (b.settledAt ?? 0) - (a.settledAt ?? 0) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

/** Reordering the active shelf must not implicitly pin its first item. */
export function reorderSidebarThreads(items: readonly SidebarOrderItem[], sourceKey: string, target: SidebarDropTarget) {
    const source = items.find(item => item.key === sourceKey);
    if (!source || (target !== 'pin-top' && target.key === sourceKey)) return null;
    const remaining = items.filter(item => item.key !== sourceKey);
    const targetIndex = target === 'pin-top' ? 0 : remaining.findIndex(item => item.key === target.key);
    if (targetIndex < 0) return null;
    const pinned = target === 'pin-top' || remaining[targetIndex].pinned;
    const insertion = targetIndex + Number(target !== 'pin-top' && target.pos === 'after');
    const order = remaining.map(item => item.key);
    order.splice(insertion, 0, sourceKey);
    return { order, action: pinned === source.pinned ? null : pinned ? 'pin' as const : 'unpin' as const };
}
