import type { ComposerAttachment } from './composerTypes';
import { getWebviewState, patchWebviewState } from './webviewState';

/** Only text goes into VS Code state. Attachment bytes remain in memory. */
const attachments = new Map<string, ComposerAttachment[]>();
const MAX_DRAFTS = 32;
const MAX_TEXT = 200_000;
export const composerDraftKey = (workspace: string, session: string | null) => JSON.stringify([workspace, session]);

const isSafeRecordKey = (key: string): boolean => key !== '__proto__' && key !== 'constructor' && key !== 'prototype';

function savedTexts(): Map<string, string> {
    const out = new Map<string, string>();
    const raw = getWebviewState().composerDrafts;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw).filter(([entryKey, entryVal]) =>
        isSafeRecordKey(entryKey) && entryKey.length <= 4096 && typeof entryVal === 'string' && entryVal.length <= MAX_TEXT).slice(-MAX_DRAFTS)) {
        out.set(key, value as string);
    }
    return out;
}

export function readComposerDraft(key: string): { text: string; attachments: ComposerAttachment[] } {
    if (!isSafeRecordKey(key)) return { text: '', attachments: [] };
    return { text: savedTexts().get(key) ?? '', attachments: attachments.get(key) ?? [] };
}

export function saveComposerDraft(key: string, text: string, files: ComposerAttachment[]): void {
    if (!isSafeRecordKey(key)) return;
    const texts = savedTexts();
    texts.delete(key);
    if (text) texts.set(key, text.slice(0, MAX_TEXT));
    // Keep the newest drafts under a total character budget as well as a count.
    let total = 0;
    const kept = [...texts.entries()].reverse().filter(([, value], index) => {
        total += value.length;
        return index < MAX_DRAFTS && total <= MAX_TEXT;
    }).reverse();
    patchWebviewState({ composerDrafts: Object.fromEntries(kept) });
    attachments.delete(key);
    if (files.length) attachments.set(key, files);
    while (attachments.size > MAX_DRAFTS) attachments.delete(attachments.keys().next().value!);
}

/** A disk ID is assigned after the first send; this is still the same chat. */
export function promoteComposerDraft(from: string, to: string): void {
    if (from === to) return;
    const draft = readComposerDraft(from);
    const queued = readComposerRecoveries(from);
    if (queued.length) { saveComposerRecoveries(from, []); saveComposerRecoveries(to, queued); }
    saveComposerDraft(from, '', []);
    saveComposerDraft(to, draft.text, draft.attachments);
}

export interface ComposerRecovery {
    id: string;
    value: string;
    attachments: ComposerAttachment[];
    missingNames: string[];
}
const recoveries = new Map<string, ComposerRecovery[]>();

/** Text and file names survive reload; attachment bytes never enter UI state. */
export function readComposerRecoveries(key: string): ComposerRecovery[] {
    if (!isSafeRecordKey(key)) return [];
    const cached = recoveries.get(key);
    if (cached) return cached;
    const raw = getWebviewState().composerRecoveries;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return [];
    const entries = (raw as Record<string, unknown>)[key];
    if (!Array.isArray(entries)) return [];
    return entries.slice(-MAX_DRAFTS).flatMap(entry => {
        if (!entry || typeof entry.id !== 'string' || entry.id.length > 128 || typeof entry.value !== 'string') return [];
        return [{ id: entry.id, value: entry.value.slice(0, MAX_TEXT), attachments: [], missingNames:
            Array.isArray(entry.names) ? entry.names.filter((name: unknown): name is string => typeof name === 'string').slice(0, 20).map((name: string) => name.slice(0, 1024)) : [] }];
    });
}

export function saveComposerRecoveries(key: string, entries: ComposerRecovery[]): void {
    if (!isSafeRecordKey(key)) return;
    recoveries.delete(key);
    recoveries.set(key, entries);
    while (recoveries.size > MAX_DRAFTS) recoveries.delete(recoveries.keys().next().value!);
    const raw = getWebviewState().composerRecoveries;
    const state = new Map<string, unknown>();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [entryKey, entryVal] of Object.entries(raw)) {
            if (isSafeRecordKey(entryKey)) state.set(entryKey, entryVal);
        }
    }
    state.delete(key);
    if (entries.length) state.set(key, entries.slice(-MAX_DRAFTS).map(entry => ({
        id: entry.id, value: entry.value.slice(0, MAX_TEXT), names: [...entry.missingNames, ...entry.attachments.map(file => file.name)].slice(0, 20),
    })));
    // Budget text separately from metadata: a maximum-length newest draft
    // must not be evicted merely because its JSON envelope adds characters.
    let remaining = MAX_TEXT;
    const kept = new Map<string, unknown>();
    for (const savedKey of [...state.keys()].slice(-MAX_DRAFTS).reverse()) {
        const queue = state.get(savedKey);
        if (!Array.isArray(queue)) continue;
        const values = queue.slice(-MAX_DRAFTS).reverse().flatMap(entry => {
            if (!entry || typeof entry.id !== 'string' || entry.id.length > 128 || typeof entry.value !== 'string') return [];
            const value = entry.value.slice(0, remaining);
            remaining -= value.length;
            const names = Array.isArray(entry.names) ? entry.names.filter((name: unknown): name is string => typeof name === 'string').slice(0, 20).map((name: string) => name.slice(0, 1024)) : [];
            return value || names.length ? [{ id: entry.id, value, names }] : [];
        }).reverse();
        if (values.length) kept.set(savedKey, values);
    }
    patchWebviewState({ composerRecoveries: Object.fromEntries([...kept.entries()].reverse()) });
}

export interface DesktopDraftEntry {
    key: string;
    projectId: string;
    sessionId?: string;
}

export interface DesktopDraftValue {
    prompt: string;
    attachments: ComposerAttachment[];
}

export interface DesktopSavedDraftView {
    key: string;
    projectId: string;
    sessionId?: string;
    resolvedSessionId?: string;
    preview: string;
    left: boolean;
}

/**
 * Collect sidebar draft entries giving the currently active thread (`left: false`)
 * precedence over any previously left entry in `leftDraftEntries` so reopening a
 * draft thread never renders it in draft mode while the user is actively inside it.
 */
export function collectSavedDrafts(params: {
    projectIds: ReadonlySet<string>;
    drafts: ReadonlyMap<string, DesktopDraftValue>;
    leftDraftEntries: readonly DesktopDraftEntry[];
    legacySessions: ReadonlyMap<string, string>;
    activeEntry: DesktopDraftEntry | null;
}): DesktopSavedDraftView[] {
    const result: DesktopSavedDraftView[] = [];
    const seenKeys = new Set<string>();
    const pushDraft = (entry: DesktopDraftEntry, left: boolean) => {
        if (!entry.key || seenKeys.has(entry.key) || !params.projectIds.has(entry.projectId)) return;
        const draft = params.drafts.get(entry.key);
        if (!draft) return;
        const text = draft.prompt.trim();
        if (!text && draft.attachments.length === 0) return;
        seenKeys.add(entry.key);
        result.push({
            key: entry.key,
            projectId: entry.projectId,
            sessionId: entry.sessionId,
            resolvedSessionId: entry.sessionId ?? params.legacySessions.get(entry.projectId),
            preview: text.replace(/\s+/g, ' ').slice(0, 96) || draft.attachments[0]?.name || '',
            left,
        });
    };
    if (params.activeEntry) {
        pushDraft(params.activeEntry, false);
    }
    for (const entry of params.leftDraftEntries) {
        pushDraft(entry, true);
    }
    return result;
}

/**
 * Promote a draft from `fromKey` to `targetKey` even after the user navigated away.
 * When `nextDraft` is omitted, reads whatever draft currently lives under `fromKey`.
 */
export function promoteDesktopDraftMap<T>(
    current: ReadonlyMap<string, T>,
    fromKey: string,
    targetKey: string,
    nextDraft?: T,
): Map<string, T> {
    if (!targetKey || targetKey === fromKey) return new Map(current);
    const resolved = nextDraft ?? current.get(fromKey);
    if (resolved === undefined && !current.has(fromKey)) return new Map(current);
    const next = new Map(current);
    if (resolved !== undefined) {
        next.set(targetKey, resolved);
    }
    next.delete(fromKey);
    return next;
}

export function promoteLeftDraftEntries(
    entries: readonly DesktopDraftEntry[],
    fromKey: string,
    targetKey: string,
    toSessionId: string,
): DesktopDraftEntry[] {
    let changed = false;
    const next: DesktopDraftEntry[] = [];
    for (const entry of entries) {
        if (entry.key === fromKey) {
            changed = true;
            if (!next.some((item) => item.key === targetKey)) {
                next.push({ ...entry, key: targetKey, sessionId: toSessionId });
            }
        } else if (!next.some((item) => item.key === entry.key)) {
            next.push(entry);
        }
    }
    return changed ? next : [...entries];
}

/**
 * Append a virtual text context attachment (`@terminal` / `@diff`) only when no
 * text attachment is already present. Preserves any existing text attachment and
 * reports `blocked: true` so the caller can surface a localized warning toast.
 */
export function tryAppendTextAttachment(
    prev: readonly ComposerAttachment[],
    nextAttachment: ComposerAttachment,
): { attachments: ComposerAttachment[]; blocked: boolean } {
    if (prev.some((item) => !item.mimeType.startsWith('image/'))) {
        return { attachments: prev as ComposerAttachment[], blocked: true };
    }
    return { attachments: [...prev, nextAttachment], blocked: false };
}
