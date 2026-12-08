import type { EditReceipt } from '../../desktop/shared/thread-contracts';

export interface DiffStat {
    added: number;
    removed: number;
}

export interface TurnDiffDirectoryNode {
    kind: 'directory';
    name: string;
    path: string;
    stat: DiffStat;
    fileCount: number;
    children: TurnDiffTreeNode[];
}

export interface TurnDiffFileNode {
    kind: 'file';
    name: string;
    path: string;
    edit: EditReceipt;
    stat: DiffStat;
}

export type TurnDiffTreeNode = TurnDiffDirectoryNode | TurnDiffFileNode;

interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: TurnDiffFileNode[];
}

function normalizeRelativePath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function compactDirectory(dir: MutableDir): TurnDiffDirectoryNode {
    let cur = dir;
    let name = dir.name;
    let fullPath = dir.path;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
        const onlyChild = cur.dirs.values().next().value as MutableDir;
        name = `${name}/${onlyChild.name}`;
        fullPath = onlyChild.path;
        cur = onlyChild;
    }

    const dirChildren = Array.from(cur.dirs.values())
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(compactDirectory);
    const fileChildren = [...cur.files].sort((a, b) => a.name.localeCompare(b.name));
    const children: TurnDiffTreeNode[] = [...dirChildren, ...fileChildren];

    let added = 0;
    let removed = 0;
    let fileCount = 0;
    for (const child of children) {
        added += child.stat.added;
        removed += child.stat.removed;
        fileCount += child.kind === 'directory' ? child.fileCount : 1;
    }

    return {
        kind: 'directory',
        name,
        path: fullPath,
        stat: { added, removed },
        fileCount,
        children,
    };
}

/**
 * Build a T3-style compacted directory tree for a turn's edited files.
 * Files sharing a directory are grouped under collapsible directory nodes,
 * and single-child folder chains (e.g. `src/components/chat`) are compacted.
 */
export function buildTurnDiffTree(edits: readonly EditReceipt[]): TurnDiffTreeNode[] {
    const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] };
    const byPath = new Map<string, TurnDiffFileNode>();

    for (const edit of edits) {
        const clean = normalizeRelativePath(edit.diff.file || '');
        if (!clean) continue;
        const existing = byPath.get(clean);
        if (existing) {
            existing.stat.added += edit.diff.added;
            existing.stat.removed += edit.diff.removed;
            existing.edit = edit;
            continue;
        }
        const parts = clean.split('/').filter(Boolean);
        const fileName = parts.pop() ?? clean;
        let current = root;
        let prefix = '';
        for (const segment of parts) {
            prefix = prefix ? `${prefix}/${segment}` : segment;
            let next = current.dirs.get(segment);
            if (!next) {
                next = { name: segment, path: prefix, dirs: new Map(), files: [] };
                current.dirs.set(segment, next);
            }
            current = next;
        }
        const node: TurnDiffFileNode = {
            kind: 'file',
            name: fileName,
            path: clean,
            edit,
            stat: { added: edit.diff.added, removed: edit.diff.removed },
        };
        byPath.set(clean, node);
        current.files.push(node);
    }

    const dirNodes = Array.from(root.dirs.values())
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(compactDirectory);
    const fileNodes = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
    return [...dirNodes, ...fileNodes];
}
