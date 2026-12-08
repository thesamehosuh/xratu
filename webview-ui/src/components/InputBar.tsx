import { AnimatePresence } from 'motion/react';
import { ComposerTextarea } from './ComposerTextarea';
import { Dropdown } from './Dropdown';
import { ComposerModelPicker, type ComposerModelPickerConnections } from './ComposerModelPicker';
import { useSlidingIndicator } from './motion/primitives';
import { ProviderIcon } from './ProviderIcon';
import { XratuLogo } from './XratuLogo';
import { CliQuotaBars } from './CliQuotaBars';
import type { CliServiceTier, DesktopEngineId } from '../../../packages/engine/src/engines/cliEngines';
import type { CliQuotaSnapshot } from '../../../desktop/shared/orchestration-contracts';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import {
    Send,
    Brain,
    ChevronDown,
    Shield,
    ListChecks,
    Check,
    Cpu,
    File,
    Link,
    Paperclip,
    Wrench,
    PencilLine,
    Plus,
    RefreshCw,
    Square,
    Terminal,
    TriangleAlert,
    X,
    Zap,
} from 'lucide-react';
import type { ModelCapability } from '../../../src/modelPicker';
import type { ComposerAttachment, ModelPingState, ThinkingLevel, TokenUsage } from '../composerTypes';
import {
    applyMentionPick, applySkillPick, detectMention, detectSkillMention, filterFiles, filterSkills,
    type MentionState, type SkillMentionItem,
} from '../mention';
import {
    applySlashCommandPick, detectSlashCommand, filterSlashCommands, isExactSlashMatch,
    preferredCommandToken, type SlashCommandItem, type SlashTriggerState,
} from '../slashCommands';
import { getLocale, t, tf } from '../i18n';
import { sniffImageMime } from '../../../src/imageAttachmentMime';
import { prefersReducedMotion } from '../motion';
import { readComposerDraft, saveComposerDraft, readComposerRecoveries, saveComposerRecoveries, type ComposerRecovery } from '../composerDrafts';

/** Fallback when no window is known for this model yet. */
const DEFAULT_CONTEXT_LIMIT = 131_072;

/** Effort variants offered when the provider reports none for a model. */
const DEFAULT_THINKING_LEVELS: ThinkingLevel[] = ['low', 'medium', 'high'];

/** Canonical weakest → strongest order for sorting provider-reported variants. */
const THINKING_ORDER: ThinkingLevel[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** i18n key per effort variant (resolved at render time, never at module scope). */
const THINKING_KEYS = {
    none: 'thinkingNone',
    minimal: 'thinkingMinimal',
    low: 'thinkingLow',
    medium: 'thinkingMedium',
    high: 'thinkingHigh',
    xhigh: 'thinkingXhigh',
    max: 'thinkingMax',
    ultra: 'thinkingUltra',
} as const satisfies Record<ThinkingLevel, string>;

const ATTACH_MAX_COUNT = 20;
const ATTACH_MAX_BYTES = 25 * 1024 * 1024;
const ATTACH_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const ATTACH_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
/** Non text/* mimes accepted as inline text attachments. */
const ATTACH_TEXT_EXTRA_TYPES = new Set([
    'application/json',
    'application/xml',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
    'application/javascript',
    'application/x-sh',
]);
/** Extensions the browser often reports with an empty/unknown MIME type;
 *  these are treated as inline text (Cline/Continue-style code context). */
const ATTACH_TEXT_EXTENSIONS = new Set([
    'txt', 'md', 'markdown', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'xml',
    'csv', 'tsv', 'ini', 'cfg', 'conf', 'env', 'log', 'properties',
    'py', 'pyw', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'css', 'scss', 'sass', 'less',
    'html', 'htm', 'vue', 'svelte', 'astro', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
    'swift', 'c', 'h', 'cpp', 'hpp', 'cc', 'hh', 'cs', 'php', 'sh', 'bash', 'zsh',
    'fish', 'ps1', 'psm1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'proto',
    'dockerfile', 'makefile', 'mk', 'cmake', 'gradle', 'lock', 'gitignore',
    'gitattributes', 'editorconfig', 'npmrc', 'diff', 'patch', 'lua', 'pl', 'pm',
    'r', 'dart', 'elm', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs', 'scala', 'groovy',
    'tf', 'tfvars', 'hcl', 'sol', 'zig', 'nim', 'v', 'asm', 's', 'm', 'mm',
]);
const IMAGE_EXT_MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
};

/** 76800 -> '76.8k', 131072 -> '131.1k', 1234567 -> '1.23M'. */
function fmtCompact(n: number): string {
    if (n < 1000) return String(n);
    if (n < 1_000_000) {
        const k = n / 1000;
        const s = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
        return `${s}k`;
    }
    const m = n / 1_000_000;
    const s = m >= 100 ? String(Math.round(m)) : m.toFixed(m >= 10 ? 1 : 2).replace(/\.?0+$/, '');
    return `${s}M`;
}

/** Nice window labels: providers quote decimal sizes (gpt-4o = 128000) while
 *  binary sizes are equally common (131072 = real 128k). Both render '128k'.
 *  Non-power-of-two megabyte values (1310720 = 1.25Mi ≈ 1.31M decimal) keep
 *  their decimals - Math.round(v / 1_048_576) rendered 1,310,720 as '1M',
 *  hiding a quarter of the real window. */
function fmtWindow(v: number): string {
    if (v % 1_048_576 === 0) return `${v / 1_048_576}M`;
    if (v % 1_000_000 === 0) return `${v / 1_000_000}M`;
    if (v > 1_000_000) {
        const m = v / 1_000_000;
        return `${m.toFixed(m >= 10 ? 1 : 2).replace(/\.?0+$/, '')}M`;
    }
    if (v % 1000 === 0) return `${v / 1000}k`;
    if (v % 1024 === 0) return `${v / 1024}k`;
    return `${Math.round(v / 1000)}k`;
}

const RING_CIRC = 2 * Math.PI * 8;

let _attachSeq = 0;
function nextAttachId(): string {
    _attachSeq += 1;
    return `a${_attachSeq}-${Date.now().toString(36)}`;
}

function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = reader.result as string;
            const comma = result.indexOf(',');
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

function isImageMime(mime: string): boolean {
    return ATTACH_IMAGE_TYPES.has(mime);
}

function isTextMime(mime: string): boolean {
    return mime.startsWith('text/') || ATTACH_TEXT_EXTRA_TYPES.has(mime);
}

/** Resolve a reliable MIME type: browsers frequently report an empty or
 *  generic type for code/config files, so fall back to the extension. */
function mimeForFile(file: File): string {
    const ext = file.name.includes('.')
        ? file.name.split('.').pop()!.toLowerCase()
        : file.name.toLowerCase();
    if (isImageMime(file.type)) return file.type;
    if (IMAGE_EXT_MIME[ext]) return IMAGE_EXT_MIME[ext];
    if (ext === 'pdf') return 'application/pdf';
    if (ATTACH_TEXT_EXTENSIONS.has(ext)) return 'text/plain';
    return file.type;
}

/** WEBP is the one image format local vision runtimes (LM Studio, Ollama's
 *  llama.cpp backend) commonly reject even when the transport encoding is
 *  right - PNG is universally supported, so re-encode webp attachments
 *  client-side in the composer. Most remote providers accept both, and PNG works
 *  everywhere, so this normalization is safe for the whole pipeline. */
async function convertWebpToPng(dataBase64: string): Promise<{ dataBase64: string; size: number }> {
    const bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }));
    try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('canvas unavailable');
        ctx.drawImage(bitmap, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('png encode failed');
        const out = new Uint8Array(await blob.arrayBuffer());
        // btoa in 32k chunks to avoid the argument-length limit on large images.
        let binary = '';
        for (let i = 0; i < out.length; i += 0x8000) {
            binary += String.fromCharCode(...out.subarray(i, i + 0x8000));
        }
        return { dataBase64: btoa(binary), size: blob.size };
    } finally {
        bitmap.close();
    }
}

/** Segmented reasoning-effort selector with a GPU-accelerated sliding accent pill. */
function ThinkingSegControl({
    options,
    activeThinking,
    disabled,
    defaultLabel,
    optionLabel,
    isKnownLevel,
    onSelect,
}: {
    options: readonly string[];
    activeThinking: string | null;
    disabled?: boolean;
    defaultLabel: string;
    optionLabel: (level: string) => string;
    isKnownLevel: (level: string) => boolean;
    onSelect: (level: string | null) => void;
}) {
    const { containerRef, indicatorRef } = useSlidingIndicator(
        `${activeThinking ?? 'default'}:${options.length}`,
        '[role="radio"][aria-checked="true"]',
    );

    return (
        <div className="thinking-seg" ref={containerRef}>
            <span ref={indicatorRef} className="xratu-sliding-pill thinking-seg-slider" aria-hidden="true" />
            {[null, ...options].map((lvl) => {
                const active = activeThinking === lvl;
                return (
                    <button
                        disabled={disabled}
                        key={lvl ?? 'default'}
                        type="button"
                        role="radio"
                        title={lvl === null ? defaultLabel : optionLabel(lvl)}
                        aria-checked={active}
                        className={`thinking-seg-opt${active ? ' selected' : ''}`}
                        onClick={() => onSelect(lvl)}
                    >
                        <span dir={lvl !== null && !isKnownLevel(lvl) ? 'ltr' : undefined}>
                            {lvl === null ? defaultLabel : optionLabel(lvl)}
                        </span>
                    </button>
                );
            })}
        </div>
    );
}

interface InputBarProps extends ComposerModelPickerConnections {
    draftKey: string;
    followUp?: { placeholder: string; sendLabel: string };
    placeholderOverride?: string;
    sendLabelOverride?: string;
    autoFocus?: boolean;
    /** Re-measure the same textarea when conversation typography changes. */
    typographyKey?: string;
    busy: boolean;
    draftText?: { value: string; onChange: Dispatch<SetStateAction<string>> };
    draftAttachments?: { value: ComposerAttachment[]; onChange: Dispatch<SetStateAction<ComposerAttachment[]>> };
    textLimit?: number;
    sendShortcut?: 'enter' | 'mod-enter';
    sendDisabled?: boolean;
    stopDisabled?: boolean;
    sendWhileBusy?: boolean;
    queueWhileBusy?: boolean;
    allowAttachments?: boolean;
    attachmentLimits?: { image: number; text: number };
    processPdfAttachment?: (file: ComposerAttachment) => Promise<ComposerAttachment[]>;
    onOpenModelSettings?: () => void;
    onOpenModelPicker?: () => void;
    modelPickerDisabled?: boolean;
    modelPickerFooter?: ReactNode;
    showModelFavorites?: boolean;
    showSummary?: boolean;
    summaryPermissionLabel?: string;
    onSend: (text: string, attachments: ComposerAttachment[], revision?: number) => boolean | void;
    keyboardSteer?: {
        runId: string;
        queue: (text: string, attachments: ComposerAttachment[]) => (() => void) | undefined;
    };
    acceptedSend?: { requestId: string; revision: number; edit?: boolean; attachments?: ComposerAttachment[] } | null;
    onAcceptedSendApplied?: () => void;
    onCancel: () => void;
    /** Suggestion-chip payload: typed into the composer char-by-char, then
     *  auto-sent. `id` re-triggers the effect for repeated picks. */
    injectedText?: { id: number; text: string; autoSend?: boolean } | null;
    onInjectedApplied?: () => void;
    models?: string[];
    modelDisplayNames?: Record<string, string>;
    modelProvider?: { id: string; label: string };
    /** Per-model capability badges (vision / no tools). */
    modelCapabilities?: Record<string, ModelCapability>;
    engineLabel?: string;
    activeEngine?: DesktopEngineId;
    onSelectEngine?: (engine: 'xratu' | 'opencode') => void;
    engineSwitchDisabled?: boolean;
    modelPings?: Record<string, ModelPingState>;
    onPingModel?: (model: string, automatic?: boolean) => void;
    /** Per-model context windows, shown as a compact badge. */
    modelWindows?: Record<string, number>;
    selectedModel?: string | null;
    modelSelectionRequired?: boolean;
    onSelectModel?: (model: string, credentialId?: string) => void;
    onRefreshModels?: () => void;
    /** True while the host is re-fetching the model list (spin the button). */
    refreshing?: boolean;
    /** The selected model has an explicit user context-window override. */
    ctxOverridden?: boolean;
    /** Persist (or clear with null) a context-window override for the
     *  selected model. */
    onSetContextWindow?: (window: number | null) => void;
    /** Reasoning effort currently selected for the model (null = Default). */
    thinkingLevel?: string | null;
    /** Persist (or clear with null) a thinking level for the selected model. */
    onSetThinkingLevel?: (level: string | null) => void;
    usage?: TokenUsage | null;
    showContextMeter?: boolean;
    /** Server-provided window for the selected model (null until known). */
    contextWindow?: number | null;
    /** Host-resolved DEFAULT window for the model (without any user override)
     *  - used to disable options that would shrink the window below what the
     *  conversation already occupies. */
    defaultContextWindow?: number | null;
    planMode?: boolean;
    yolo?: boolean | null;
    onTogglePlan?: () => void;
    onToggleYolo?: () => void;
    permissionOptions?: { value: string; label: string }[];
    permissionValue?: string;
    onSelectPermission?: (value: string) => void;
    policyDisabled?: boolean;
    clearSessionApprovals?: { label: string; onClear: () => void };
    statusSlot?: ReactNode;
    proxySlot?: ReactNode;
    /** Slot for the git branch drop-up: rendered in the composer's popup layer
     *  so `.model-pop` anchors it above the card like the @-mention picker. */
    branchPicker?: ReactNode;
    /** Heuristic vision support of the selected model (null = unknown). */
    modelVisionCapable?: boolean | null;
    /** The host rejected the last send - restore its value + attachments. */
    restoreDraft?: Array<{ id: string; value: string; attachments: ComposerAttachment[] }>;
    onRestoreApplied?: (ids: string[]) => void;
    /** Files the host read for attachment (picker/commands via attachUris). */
    injectedAttachments?: ComposerAttachment[] | null;
    onInjectedAttachmentsApplied?: (attachments: ComposerAttachment[]) => void;
    /** Host-side attachment rejection - shown inline, auto-dismissed.
     *  Keyed: every host post is a fresh error object. */
    hostError?: { id: number; value: string; valueKey?: string; params?: Record<string, string> } | null;
    onHostErrorApplied?: () => void;
    /** Message loaded into the composer for editing (pencil flow): the
     *  composer prefills its text; sending performs the rewind-resend
     *  instead of opening a new turn. Null = normal compose mode. */
    editDraft?: { value: string; attachments?: ComposerAttachment[] } | null;
    editingQueued?: boolean;
    queuedEditPending?: boolean;
    releasedQueuedEdit?: string | null;
    /** Leave edit mode (Escape or the banner's cancel button). */
    onCancelEdit?: () => void;
    /** Workspace file list for the @-mention popup (host-provided; null
     *  until the first request is answered). */
    workspaceFiles?: string[] | null;
    workspaceFileStatus?: 'unavailable' | 'truncated';
    /** Fire when the mention popup opens - the host answers with fileList. */
    onRequestFiles?: () => void;
    /** Built-in virtual context mentions (@diff, @terminal) shown at the top of the @ popup. */
    contextMentions?: Array<{ id: string; label: string; description: string }>;
    onPickContextMention?: (id: string) => void;
    /** Discovered enabled skills for the `$skill` mention popup. */
    availableSkills?: SkillMentionItem[];
    onRequestSkills?: () => void;
    skillMenuHeading?: string;
    skillNoMatches?: string;
    /** Bilingual slash command catalog for the `/` popup. */
    slashCommands?: SlashCommandItem[];
    onRequestSlashCommands?: () => void;
    onExecuteSlashCommand?: (item: SlashCommandItem) => boolean | void;
    slashMenuHeading?: string;
    slashNoMatches?: string;
    /** Increment to imperatively open the floating model picker (used by `/model`). */
    openModelPickerNonce?: number;
    /** Predicted next prompt from a CLI engine (applied with Tab when composer is empty). */
    promptSuggestion?: string | null;
    onAcceptPromptSuggestion?: (text: string) => void;
    onDismissPromptSuggestion?: () => void;
    /** Claude Fast Mode toggle. */
    fastMode?: boolean;
    onToggleFastMode?: () => void;
    /** Codex speed tier selector (standard / fast / ultrafast). */
    serviceTier?: CliServiceTier;
    availableServiceTiers?: readonly CliServiceTier[];
    onSelectServiceTier?: (tier: CliServiceTier) => void;
    /** Live CLI subscription quota snapshot shown inside the context meter hover card. */
    cliQuota?: CliQuotaSnapshot | null;
}

export function InputBar({
    draftKey,
    followUp,
    placeholderOverride,
    sendLabelOverride,
    autoFocus,
    typographyKey,
    acceptedSend,
    onAcceptedSendApplied,
    busy,
    draftText,
    draftAttachments,
    textLimit,
    sendShortcut = 'enter',
    sendDisabled,
    stopDisabled,
    sendWhileBusy = true,
    queueWhileBusy,
    allowAttachments = true,
    attachmentLimits,
    processPdfAttachment,
    onOpenModelSettings,
    onOpenModelPicker,
    modelPickerDisabled,
    modelPickerFooter,
    showModelFavorites,
    showSummary = true,
    summaryPermissionLabel,
    onSend,
    keyboardSteer,
    onCancel,
    injectedText,
    onInjectedApplied,
    models = [],
    modelDisplayNames,
    modelProvider,
    modelCapabilities,
    engineLabel, activeEngine, onSelectEngine, engineSwitchDisabled, modelPings,
    pickerCredentials, activePickerCredential, providerModels, selectingModel, modelSelectionError,
    modelFavorites, availableEngines, cliEngineCustomModels, cliEngineModels, opencodeFreeOnly, onToggleOpenCodeFreeOnly, localRuntimes, onBrowseProvider, onToggleModelFavorite, onSelectEngineModel, onSwitchEngine,
    onSelectLocalRuntimeModel, onAddConnection, addConnectionLabel,
    onPingModel,
    modelWindows,
    selectedModel,
    modelSelectionRequired = false,
    onSelectModel,
    onRefreshModels,
    refreshing,
    thinkingLevel,
    onSetThinkingLevel,
    usage,
    showContextMeter = false,
    contextWindow,
    planMode = false,
    yolo = false,
    onTogglePlan,
    onToggleYolo,
    permissionOptions, permissionValue, onSelectPermission, policyDisabled = false, clearSessionApprovals,
    statusSlot,
    proxySlot,
    modelVisionCapable,
    restoreDraft,
    onRestoreApplied,
    injectedAttachments,
    onInjectedAttachmentsApplied,
    hostError,
    onHostErrorApplied,
    editDraft,
    editingQueued,
    queuedEditPending,
    releasedQueuedEdit,
    onCancelEdit,
    workspaceFiles,
    workspaceFileStatus,
    onRequestFiles,
    contextMentions,
    onPickContextMention,
    availableSkills,
    onRequestSkills,
    skillMenuHeading,
    skillNoMatches,
    slashCommands,
    onRequestSlashCommands,
    onExecuteSlashCommand,
    slashMenuHeading,
    slashNoMatches,
    openModelPickerNonce,
    promptSuggestion,
    onAcceptPromptSuggestion,
    onDismissPromptSuggestion,
    fastMode,
    onToggleFastMode,
    serviceTier,
    availableServiceTiers,
    onSelectServiceTier,
    cliQuota,
    branchPicker,
}: InputBarProps) {
    const inputId = useId();
    const inputLabel = placeholderOverride ?? followUp?.placeholder ?? t('inputSrLabel');
    const [initialDraft] = useState(() => readComposerDraft(draftKey));
    const [uncontrolledValue, setUncontrolledValue] = useState(initialDraft.text);
    const value = draftText?.value ?? uncontrolledValue;
    const setValue = draftText?.onChange ?? setUncontrolledValue;
    const [recoveryDrafts, setRecoveryDrafts] = useState<ComposerRecovery[]>(() => readComposerRecoveries(draftKey));
    const [pickerOpen, setPickerOpen] = useState(false);
    useEffect(() => { if (modelPickerDisabled) setPickerOpen(false); }, [modelPickerDisabled]);
    const lastModelPickerNonce = useRef(openModelPickerNonce ?? 0);
    useEffect(() => {
        if (!openModelPickerNonce || openModelPickerNonce === lastModelPickerNonce.current) return;
        lastModelPickerNonce.current = openModelPickerNonce;
        if (modelPickerDisabled) return;
        onOpenModelPicker?.();
        setPickerOpen(true);
    }, [openModelPickerNonce, modelPickerDisabled, onOpenModelPicker]);
    const [engineOpen, setEngineOpen] = useState(false);
    const autoPinged = useRef(new Set<string>());
    useEffect(() => {
        if (!pickerOpen) { autoPinged.current.clear(); return; }
        if (!onPingModel) return;
        for (const model of models) {
            if (modelCapabilities?.[model]?.free !== true || autoPinged.current.has(model)) continue;
            autoPinged.current.add(model);
            if (modelPings?.[model]?.status !== 'checking') onPingModel(model, true);
        }
    }, [pickerOpen, models, modelCapabilities, modelPings, onPingModel]);
    const [attachMenuOpen, setAttachMenuOpen] = useState(false);
    const [attachMenuCollapsed, setAttachMenuCollapsed] = useState(false);
    const [uncontrolledAttachments, setUncontrolledAttachments] = useState<ComposerAttachment[]>(initialDraft.attachments);
    const attachments = draftAttachments?.value ?? uncontrolledAttachments;
    const setAttachments = draftAttachments?.onChange ?? setUncontrolledAttachments;
    const editRecoveryId = useRef(`edit-draft-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    useEffect(() => {
        // Reloading during an edit recovers its text separately from the
        // ordinary draft; it never repeats the rewind automatically.
        saveComposerRecoveries(draftKey, editDraft && (value || attachments.length)
            ? [...recoveryDrafts, { id: editRecoveryId.current, value, attachments, missingNames: [] }]
            : recoveryDrafts);
    }, [draftKey, recoveryDrafts, editDraft, value, attachments]);
    const draftRevision = useRef(0);
    useLayoutEffect(() => { draftRevision.current++; }, [value, attachments]);
    const pendingKeyboardSteer = useRef<{
        runId: string;
        text: string;
        at: number;
        steer: () => void;
    } | null>(null);
    useEffect(() => {
        if (!acceptedSend) return;
        if (acceptedSend.edit && editDraft && acceptedSend.revision !== draftRevision.current) {
            setRecoveryDrafts(previous => previous.some(draft => draft.id === acceptedSend.requestId) ? previous : [...previous, { id: acceptedSend.requestId, value, attachments, missingNames: [] }]);
        } else if (!acceptedSend.edit && acceptedSend.revision === draftRevision.current) {
            setValue(''); setAttachments(previous => previous.filter(file => !acceptedSend.attachments?.includes(file)));
        }
        onAcceptedSendApplied?.();
    }, [acceptedSend, onAcceptedSendApplied]);
    const [attachError, setAttachError] = useState<string | null>(null);
    const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);
    useEffect(() => {
        if (!lightboxImage) return;
        const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setLightboxImage(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [lightboxImage]);
    // Attachment errors auto-dismiss - they describe a single rejected file,
    // so lingering forever is noise (the chips themselves persist).
    useEffect(() => {
        if (!attachError) return;
        const timer = setTimeout(() => setAttachError(null), 5000);
        return () => clearTimeout(timer);
    }, [attachError]);
    // Historical edits are temporary; cancelling returns to the normal draft.
    const ordinaryDraft = useRef(initialDraft);
    const wasEditing = useRef(false);
    const queuedEditSnapshot = useRef<{ value: string; id?: string } | null>(null);
    useEffect(() => {
        if (editingQueued && editDraft) queuedEditSnapshot.current = { value: editDraft.value, id: (editDraft as { id?: string }).id };
    }, [editingQueued, editDraft]);
    useEffect(() => {
        if (editDraft) {
            wasEditing.current = true;
            return;
        }
        if (wasEditing.current) {
            wasEditing.current = false;
            const queued = queuedEditSnapshot.current;
            if (queued && releasedQueuedEdit === queued.id && value !== queued.value) {
                setRecoveryDrafts(previous => [...previous, { id: `queued-${releasedQueuedEdit}`, value, attachments, missingNames: [] }]);
            }
            queuedEditSnapshot.current = null;
            setValue(ordinaryDraft.current.text);
            setAttachments(ordinaryDraft.current.attachments);
            return;
        }
        ordinaryDraft.current = { text: value, attachments };
        if (!draftText) saveComposerDraft(draftKey, value, attachments);
    }, [draftKey, value, attachments, editDraft, releasedQueuedEdit, draftText, setValue]);
    // @-mention, $skill, and /slash popup state
    const [mention, setMention] = useState<MentionState | null>(null);
    const [mentionIdx, setMentionIdx] = useState(0);
    const [skillMention, setSkillMention] = useState<MentionState | null>(null);
    const [skillMentionIdx, setSkillMentionIdx] = useState(0);
    const [slashTrigger, setSlashTrigger] = useState<SlashTriggerState | null>(null);
    const [slashIdx, setSlashIdx] = useState(0);
    const slashListRef = useRef<HTMLDivElement | null>(null);
    const ref = useRef<HTMLTextAreaElement | null>(null);
    const pickerRef = useRef<HTMLButtonElement | null>(null);
    const popRef = useRef<HTMLDivElement | null>(null);
    const attachBtnRef = useRef<HTMLButtonElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const composerRef = useRef<HTMLDivElement | null>(null);
    const inputBarRef = useRef<HTMLDivElement>(null);
    const ctxMeterRef = useRef<HTMLSpanElement>(null);
    const [ctxHoverPos, setCtxHoverPos] = useState<{ left: number; bottom: number } | null>(null);
    const policyRef = useRef<HTMLDivElement>(null);
    const [policyOpen, setPolicyOpen] = useState<'mode' | 'approval' | null>(null);

    // Hold the composer open across pointerdown -> click when clicking any interactive
    // button/control outside the dock so collapsing never shifts the target under the cursor.
    useEffect(() => {
        let releaseTimer: number | null = null;
        const release = () => {
            if (releaseTimer !== null) window.clearTimeout(releaseTimer);
            releaseTimer = window.setTimeout(() => {
                releaseTimer = null;
                inputBarRef.current?.classList.remove('composer-hold-open');
            }, 60);
        };
        const onPointerDown = (event: MouseEvent) => {
            const bar = inputBarRef.current;
            if (!bar) return;
            const dock = bar.closest('.compose-dock');
            if (!dock || !dock.matches(':focus-within')) return;
            const target = event.target instanceof Element ? event.target : null;
            if (!target || dock.contains(target)) return;
            const interactive = target.closest(
                'button, a, summary, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [role="checkbox"], label',
            );
            if (!interactive) return;
            if (releaseTimer !== null) {
                window.clearTimeout(releaseTimer);
                releaseTimer = null;
            }
            bar.classList.add('composer-hold-open');
        };
        document.addEventListener('mousedown', onPointerDown, true);
        document.addEventListener('mouseup', release, true);
        window.addEventListener('blur', release);
        return () => {
            if (releaseTimer !== null) window.clearTimeout(releaseTimer);
            document.removeEventListener('mousedown', onPointerDown, true);
            document.removeEventListener('mouseup', release, true);
            window.removeEventListener('blur', release);
        };
    }, []);

    const showCtxHover = useCallback(() => {
        const el = ctxMeterRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const cardW = 224;
        const rawLeft = rect.left + rect.width / 2 - cardW / 2;
        const left = Math.max(10, Math.min(rawLeft, window.innerWidth - cardW - 10));
        const bottom = Math.max(10, window.innerHeight - rect.top + 8);
        setCtxHoverPos({ left: Math.round(left), bottom: Math.round(bottom) });
    }, []);
    const hideCtxHover = useCallback(() => setCtxHoverPos(null), []);
    useEffect(() => {
        if (!policyOpen) return;
        policyRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
        const close = (event: MouseEvent) => { if (!policyRef.current?.contains(event.target as Node)) setPolicyOpen(null); };
        document.addEventListener('mousedown', close);
        return () => document.removeEventListener('mousedown', close);
    }, [policyOpen]);


    // The context window comes from the model probe's authoritative table -
    // no client-side copy that can drift. The meter shows the conversation's
    // token consumption against that window, LIVE while a response streams:
    // the local agent emits estimated cumulative usage events per streamed
    // output token, so every streamed token counts as it arrives.
    const limit = contextWindow ?? DEFAULT_CONTEXT_LIMIT;
    const usedTokens = (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0);
    const usagePercent = limit > 0 ? Math.min(100, Math.max(0, (usedTokens / limit) * 100)) : 0;

    // Effort variants for the selected model: the provider's reported set when
    // it exposes one, else the conservative default set. Sorted weakest →
    // strongest for the segmented control.
    const thinkingOptions = useMemo<string[]>(() => {
        const native = selectedModel ? modelCapabilities?.[selectedModel]?.variants : undefined;
        if (native) return native;
        const reported = selectedModel ? modelCapabilities?.[selectedModel]?.reasoningLevels : undefined;
        if (!reported?.length) return DEFAULT_THINKING_LEVELS;
        return [...reported].sort((a, b) => THINKING_ORDER.indexOf(a) - THINKING_ORDER.indexOf(b));
    }, [selectedModel, modelCapabilities]);
    // A persisted variant the model no longer reports reads as Default, so the
    // chip and the radio group never show a level the request would drop.
    const activeThinking = thinkingLevel && thinkingOptions.includes(thinkingLevel) ? thinkingLevel : null;
    const thinkingLabel = (level: string) => Object.prototype.hasOwnProperty.call(THINKING_KEYS, level) ? t(THINKING_KEYS[level as ThinkingLevel]) : level;

    // While a run streams the composer becomes a STEER box: the button is a
    // stop square only while the composer is EMPTY - the moment there is
    // text (or an attachment) to send it reverts to Send, so steering never
    // requires firing the cancel button by mistake.
    const canSend = !sendDisabled && (!busy || sendWhileBusy) && (editingQueued ? !queuedEditPending : !modelSelectionRequired && !selectingModel)
        && (!!value.trim() || attachments.length > 0);
    const stopping = busy && !canSend && !editingQueued;

    const totalAttachBytes = useMemo(
        () => attachments.reduce((sum, a) => sum + a.size, 0),
        [attachments]
    );

    const recoverDraft = (draft: ComposerRecovery) => {
        const ids = new Set(attachments.map(file => file.id));
        const next = [...attachments, ...draft.attachments.filter(file => !ids.has(file.id))];
        if (next.length > ATTACH_MAX_COUNT || next.reduce((sum, file) => sum + file.size, 0) > ATTACH_MAX_TOTAL_BYTES) {
            setAttachError(t('attachTotalTooLarge')); return;
        }
        if (draft.value) setValue(current => current.trim() ? `${current}\n\n${draft.value}` : draft.value);
        setAttachments(next);
        setRecoveryDrafts(previous => draft.missingNames.length
            ? previous.map(entry => entry.id === draft.id ? { ...entry, value: '', attachments: [] } : entry)
            : previous.filter(entry => entry.id !== draft.id));
        ref.current?.focus();
    };

    // Suggestion chips: the picked prompt is typed into the composer
    // char-by-char (visible "someone is writing this" beat) and auto-sent
    // after a short pause. Any user keypress takes over - typing keeps the
    // partial text for editing; Escape aborts. Callbacks are read through
    // refs so a re-render never restarts the animation mid-flight.
    const [typing, setTyping] = useState(false);
    const typeTimerRef = useRef<number | null>(null);
    const sendBeatRef = useRef<number | null>(null);
    const injectedAppliedRef = useRef(onInjectedApplied);
    const sendRef = useRef(onSend);
    const modelSelectionRequiredRef = useRef(modelSelectionRequired);
    injectedAppliedRef.current = onInjectedApplied;
    sendRef.current = onSend;
    modelSelectionRequiredRef.current = modelSelectionRequired;

    const clearInjectionTimers = useCallback(() => {
        if (typeTimerRef.current != null) {
            window.clearInterval(typeTimerRef.current);
            typeTimerRef.current = null;
        }
        if (sendBeatRef.current != null) {
            window.clearTimeout(sendBeatRef.current);
            sendBeatRef.current = null;
        }
        setTyping(false);
    }, []);

    useEffect(() => {
        if (!injectedText) return;
        const full = injectedText.text;
        if (injectedText.autoSend === false) {
            clearInjectionTimers();
            setValue((current) => current.trim() ? `${current}\n\n${full}` : full);
            setMention(null); ref.current?.focus(); injectedAppliedRef.current?.(); return;
        }
        clearInjectionTimers();
        setValue('');
        // The typewriter rewrites the text - any live @-mention token is dead.
        setMention(null);
        ref.current?.focus();
        if (prefersReducedMotion()) {
            // No char-by-char theatre; the same send beat still gives the
            // user a window to take over (any keypress cancels the auto-send).
            setValue(full);
            sendBeatRef.current = window.setTimeout(() => {
                sendBeatRef.current = null;
                injectedAppliedRef.current?.();
                if (modelSelectionRequiredRef.current) return;
                if (sendRef.current(full, [], draftRevision.current) !== false) setValue('');
            }, 450);
            return clearInjectionTimers;
        }
        setTyping(true);
        let i = 0;
        // Adaptive pace: long workflow prompts finish in ~1s, short ones keep
        // the char-by-char feel.
        const step = Math.max(2, Math.ceil(full.length / 70));
        typeTimerRef.current = window.setInterval(() => {
            i = Math.min(full.length, i + step);
            setValue(full.slice(0, i));
            if (i >= full.length) {
                if (typeTimerRef.current != null) {
                    window.clearInterval(typeTimerRef.current);
                    typeTimerRef.current = null;
                }
                setTyping(false);
                sendBeatRef.current = window.setTimeout(() => {
                    sendBeatRef.current = null;
                    injectedAppliedRef.current?.();
                    if (modelSelectionRequiredRef.current) return;
                    if (sendRef.current(full, [], draftRevision.current) !== false) setValue('');
                }, 450);
            }
        }, 16);
        return clearInjectionTimers;
    }, [injectedText, clearInjectionTimers, setValue]);

    // A rejected steer must not replace newer typing. When the composer is
    // empty, restore directly; otherwise expose an explicit recovery action.
    useEffect(() => {
        if (!restoreDraft?.length) return;
        if (restoreDraft.length === 1 && !value && attachments.length === 0 && !editDraft && recoveryDrafts.length === 0) {
            setValue(restoreDraft[0].value);
            setAttachments(restoreDraft[0].attachments);
        } else {
            setRecoveryDrafts(previous => {
                const ids = new Set(previous.map(entry => entry.id));
                return [...previous, ...restoreDraft.filter(draft => !ids.has(draft.id)).map(draft => ({ ...draft, missingNames: [] }))];
            });
        }
        onRestoreApplied?.(restoreDraft.map(draft => draft.id));
    }, [restoreDraft, onRestoreApplied, value, attachments, editDraft, recoveryDrafts.length]);

    // Edit mode: the pencil loaded a past user message - prefill the
    // composer, drop any in-flight suggestion/mention, and focus. Sending
    // now rewinds + resends (App decides via handleSend); Escape or the
    // banner's cancel exits back to normal compose mode.
    useEffect(() => {
        if (!editDraft) return;
        clearInjectionTimers();
        setValue(editDraft.value);
        // An unsent normal draft must not ride along: the edit starts from
        // the historical message alone, attachments are added fresh.
        setAttachments(editDraft.attachments ?? []);
        setAttachError(null);
        setMention(null);
        setSlashTrigger(null);
        setAttachMenuOpen(false);
        ref.current?.focus();
    }, [editDraft, clearInjectionTimers]);

    useEffect(() => {
        if (!pickerOpen) return;
        const onDocClick = (e: MouseEvent) => {
            const target = e.target as Node;
            if (pickerRef.current?.contains(target) || popRef.current?.contains(target)) return;
            setPickerOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); setPickerOpen(false); pickerRef.current?.focus(); }
        };
        document.addEventListener('mousedown', onDocClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDocClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [pickerOpen]);

    // Close attach menu on outside click / Escape.
    useEffect(() => {
        if (!attachMenuOpen) return;
        const onDocClick = (e: MouseEvent) => {
            const target = e.target as Node;
            if (attachBtnRef.current?.contains(target)) return;
            const menu = composerRef.current?.querySelector('.attach-menu');
            if (menu?.contains(target)) return;
            setAttachMenuOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); setAttachMenuOpen(false); attachBtnRef.current?.focus(); }
        };
        document.addEventListener('mousedown', onDocClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDocClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [attachMenuOpen]);

    // Measure expanded geometry, even while the mounted input is a slim pill.
    const resizeTextarea = useCallback(() => {
        const el = ref.current;
        if (!el || !el.clientWidth) return;
        const transition = el.style.transition;
        el.style.transition = 'none';
        el.classList.add('is-sizing');
        el.style.height = 'auto';
        const maximum = parseFloat(getComputedStyle(el).maxHeight) || 140;
        el.style.height = `${Math.min(el.scrollHeight, maximum)}px`;
        el.classList.remove('is-sizing');
        // Restore the resting geometry before enabling focus transitions again.
        el.getBoundingClientRect();
        el.style.transition = transition;
    }, []);
    useLayoutEffect(resizeTextarea, [value, typographyKey, resizeTextarea]);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const container = el.closest('.compose-dock') ?? el.parentElement ?? el;
        let width = container.getBoundingClientRect().width;
        let raf: number | null = null;
        const observer = new ResizeObserver(() => {
            if (raf !== null) return;
            raf = window.requestAnimationFrame(() => {
                raf = null;
                const next = container.getBoundingClientRect().width;
                if (Math.abs(next - width) < .5) return;
                width = next;
                resizeTextarea();
            });
        });
        observer.observe(container);
        document.fonts?.addEventListener('loadingdone', resizeTextarea);
        return () => {
            if (raf !== null) window.cancelAnimationFrame(raf);
            observer.disconnect();
            document.fonts?.removeEventListener('loadingdone', resizeTextarea);
        };
    }, [resizeTextarea]);

    const addFiles = useCallback(async (files: FileList | File[]) => {
        setAttachError(null);
        const arr = Array.from(files);
        const result: ComposerAttachment[] = [];
        let addedBytes = totalAttachBytes;
        for (const file of arr) {
            const mimeType = mimeForFile(file);
            const image = isImageMime(mimeType);
            if (attachmentLimits && !(mimeType === 'image/png' || mimeType === 'image/jpeg' || isTextMime(mimeType))) {
                setAttachError(t('attachDesktopType'));
                continue;
            }
            if (attachmentLimits && [...attachments, ...result].some(a => isImageMime(a.mimeType) === image)) {
                setAttachError(t(image ? 'attachOneImage' : 'attachOneText'));
                continue;
            }
            if (attachments.length + result.length >= ATTACH_MAX_COUNT) {
                setAttachError(t('attachTooMany'));
                break;
            }
            if (file.size === 0) {
                setAttachError(t('attachEmpty').replace('{name}', file.name));
                continue;
            }
            if (file.size > ((image ? attachmentLimits?.image : attachmentLimits?.text) ?? ATTACH_MAX_BYTES)) {
                const key = attachmentLimits ? (image ? 'attachImageLimit' : 'attachTextLimit') : 'attachTooLarge';
                setAttachError(t(key).replace('{name}', file.name));
                continue;
            }
            if (addedBytes + file.size > ATTACH_MAX_TOTAL_BYTES) {
                setAttachError(t('attachTotalTooLarge'));
                break;
            }
            // PDFs are accepted here and text-extracted host-side before the
            // request is built.
            if (!isImageMime(mimeType) && !isTextMime(mimeType) && !(mimeType === 'application/pdf' && processPdfAttachment)) {
                setAttachError(t('attachUnsupported').replace('{name}', file.name));
                continue;
            }
            try {
                let dataBase64: string;
                let size = file.size;
                let effectiveMime = mimeType;
                const name = file.name;
                if (mimeType === 'image/webp') {
                    const converted = await convertWebpToPng(await fileToBase64(file));
                    dataBase64 = converted.dataBase64;
                    size = converted.size;
                    effectiveMime = 'image/png';
                } else {
                    dataBase64 = await fileToBase64(file);
                }
                if (isImageMime(effectiveMime) && sniffImageMime(dataBase64) !== effectiveMime) {
                    setAttachError(t(attachmentLimits ? 'attachImageType' : 'attachUnsupported').replace('{name}', name));
                    continue;
                }
                if (effectiveMime === 'application/pdf' && processPdfAttachment) {
                    const processed: ComposerAttachment[] = [];
                    for (const part of await processPdfAttachment({ id: nextAttachId(), name, mimeType: effectiveMime, size, dataBase64 })) {
                        if (part.size > ATTACH_MAX_BYTES) {
                            setAttachError(t('attachTooLarge').replace('{name}', part.name));
                            continue;
                        }
                        if (addedBytes + part.size > ATTACH_MAX_TOTAL_BYTES) {
                            setAttachError(t('attachTotalTooLarge'));
                            break;
                        }
                        addedBytes += part.size;
                        processed.push(part);
                    }
                    result.push(...processed);
                    continue;
                }
                if (size > ATTACH_MAX_BYTES) {
                    setAttachError(t('attachTooLarge').replace('{name}', file.name));
                    continue;
                }
                if (addedBytes + size > ATTACH_MAX_TOTAL_BYTES) {
                    setAttachError(t('attachTotalTooLarge'));
                    break;
                }
                addedBytes += size;
                result.push({
                    id: nextAttachId(),
                    name,
                    mimeType: effectiveMime,
                    size,
                    dataBase64,
                });
            } catch {
                setAttachError(t('attachReadError').replace('{name}', file.name));
            }
        }
        if (result.length > 0) {
            setAttachments((prev) => [...prev, ...result.filter(file => !attachmentLimits ||
                !prev.some(a => isImageMime(a.mimeType) === isImageMime(file.mimeType)))]);
        }
    }, [attachments, attachmentLimits, processPdfAttachment, setAttachments, totalAttachBytes]);

    const removeAttachment = useCallback((id: string) => {
        setAttachments((prev) => prev.filter((a) => a.id !== id));
        setAttachError(null);
    }, [setAttachments]);

    // Virtual context mentions (@diff, @terminal) filtered by the typed query.
    const matchedContextMentions = useMemo(() => {
        if (!mention || !contextMentions?.length) return [];
        const q = mention.query.trim().toLowerCase();
        if (!q) return contextMentions;
        return contextMentions.filter((item) => item.id.toLowerCase().includes(q) || item.label.toLowerCase().includes(q));
    }, [contextMentions, mention]);
    // Workspace file list for the mention popup, ranked by the typed query.
    const mentionFiles = useMemo(
        () => filterFiles(workspaceFiles ?? [], mention?.query ?? ''),
        [workspaceFiles, mention?.query],
    );
    const totalMentionCount = matchedContextMentions.length + mentionFiles.length;
    // Keep the highlight in range as the query narrows the list.
    useEffect(() => {
        setMentionIdx((i) => Math.min(i, Math.max(0, totalMentionCount - 1)));
    }, [totalMentionCount]);
    // Ask the host for the file list exactly once per popup opening.
    const requestedFilesRef = useRef(false);
    useEffect(() => {
        if (mention && !requestedFilesRef.current) {
            requestedFilesRef.current = true;
            onRequestFiles?.();
        }
        if (!mention) requestedFilesRef.current = false;
    }, [mention, onRequestFiles]);

    const pickContextMention = useCallback((id: string) => {
        if (!mention) return;
        const { text, caret } = applyMentionPick(value, mention.start, mention.caret);
        setValue(text);
        setMention(null);
        setMentionIdx(0);
        onPickContextMention?.(id);
        requestAnimationFrame(() => {
            const el = ref.current;
            if (el) {
                el.focus();
                el.setSelectionRange(caret, caret);
            }
        });
    }, [mention, onPickContextMention, setValue, value]);

    /** Turn a picked workspace file into a REFERENCE chip: path only, zero
     *  bytes - the host reads the content at send time. The `@token` is
     *  removed from the text (the chip carries the reference). */
    const pickMentionFile = useCallback((relPath: string) => {
        if (!mention) return;
        if (attachmentLimits && attachments.some(a => !isImageMime(a.mimeType) && a.path !== relPath)) {
            setAttachError(t('attachOneText'));
            return;
        }
        const { text, caret } = applyMentionPick(value, mention.start, mention.caret);
        setValue(text);
        setMention(null);
        setMentionIdx(0);
        setAttachments((prev) => {
            if (prev.some(a => a.path === relPath || (attachmentLimits && !isImageMime(a.mimeType)))) return prev;
            if (prev.length >= ATTACH_MAX_COUNT) { setAttachError(t('attachTooMany')); return prev; }
            return [...prev, {
                id: nextAttachId(),
                name: relPath,
                mimeType: '',
                size: 0,
                dataBase64: '',
                path: relPath,
            }];
        });
        // Restore caret position after the re-render.
        requestAnimationFrame(() => {
            const el = ref.current;
            if (el) {
                el.focus();
                el.setSelectionRange(caret, caret);
            }
        });
    }, [attachments, attachmentLimits, mention, setAttachments, setValue, value]);

    const filteredSkillItems = useMemo(
        () => (skillMention && availableSkills ? filterSkills(availableSkills, skillMention.query, 20) : []),
        [skillMention, availableSkills],
    );

    const pickSkillItem = useCallback((skillName: string) => {
        if (!skillMention) return;
        const { text, caret } = applySkillPick(value, skillMention.start, skillMention.caret, skillName);
        setValue(text);
        setSkillMention(null);
        setSkillMentionIdx(0);
        requestAnimationFrame(() => {
            const el = ref.current;
            if (el) {
                el.focus();
                el.setSelectionRange(caret, caret);
            }
        });
    }, [skillMention, setValue, value]);

    const filteredSlashItems = useMemo(
        () => (slashTrigger && slashCommands ? filterSlashCommands(slashCommands, slashTrigger.query, { busy, limit: 36 }) : []),
        [slashTrigger, slashCommands, busy],
    );
    useEffect(() => {
        setSlashIdx((i) => Math.min(i, Math.max(0, filteredSlashItems.length - 1)));
    }, [filteredSlashItems.length]);
    useEffect(() => {
        if (!slashTrigger) return;
        const list = slashListRef.current;
        const selected = list?.querySelector<HTMLElement>('[aria-selected="true"]');
        selected?.scrollIntoView({ block: 'nearest' });
    }, [slashIdx, slashTrigger]);

    const pickSlashItem = useCallback((item: SlashCommandItem, mode: 'complete' | 'submit') => {
        if (!slashTrigger) return;
        const activeLocale = getLocale() === 'fa' ? 'fa' : 'en';
        const exact = isExactSlashMatch(item, slashTrigger.query);
        const shouldRunNow = mode === 'submit'
            && onExecuteSlashCommand
            && (exact || item.argMode === 'none' || item.runOnPick === true);
        if (shouldRunNow) {
            setSlashTrigger(null);
            setSlashIdx(0);
            if (onExecuteSlashCommand(item) !== false) {
                setValue('');
                requestAnimationFrame(() => ref.current?.focus());
                return;
            }
        }
        const chosen = preferredCommandToken(item, activeLocale, slashTrigger.typedPersian, slashTrigger.query);
        const { text, caret } = applySlashCommandPick(
            value,
            slashTrigger.start,
            slashTrigger.caret,
            chosen,
            item.argMode !== 'none',
        );
        setValue(text);
        setSlashTrigger(null);
        setSlashIdx(0);
        requestAnimationFrame(() => {
            const el = ref.current;
            if (el) {
                el.focus();
                el.setSelectionRange(caret, caret);
            }
        });
    }, [onExecuteSlashCommand, setValue, slashTrigger, value]);

    const onValueChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        pendingKeyboardSteer.current = null;
        const next = e.target.value;
        const caret = e.target.selectionStart ?? next.length;
        setValue(next);
        const fileHit = editingQueued || !allowAttachments ? null : detectMention(next, caret);
        setMention(fileHit);
        const skillHit = !fileHit && !editingQueued && availableSkills !== undefined
            ? detectSkillMention(next, caret)
            : null;
        if (skillHit && !skillMention) {
            onRequestSkills?.();
            setSkillMentionIdx(0);
        }
        setSkillMention(skillHit);
        const slashHit = !fileHit && !skillHit && !editingQueued && slashCommands !== undefined
            ? detectSlashCommand(next, caret)
            : null;
        if (slashHit && !slashTrigger) {
            onRequestSlashCommands?.();
            setSlashIdx(0);
        } else if (slashHit && slashTrigger && slashHit.query !== slashTrigger.query) {
            setSlashIdx(0);
        }
        setSlashTrigger(slashHit);
    };

    const submit = (keyboardAt?: number) => {
        pendingKeyboardSteer.current = null;
        if (!canSend) return;
        const text = value.trim();
        // Attachments are a valid user turn even when no text is supplied.
        // No busy guard here: while a run streams, onSend QUEUES the turn
        // (App decides send-vs-queue) - dropping the input would lose it.
        if ((!text && attachments.length === 0)) return;
        const steer = keyboardAt !== undefined ? keyboardSteer?.queue(text, attachments) : undefined;
        if (steer && keyboardSteer && keyboardAt !== undefined) {
            pendingKeyboardSteer.current = { runId: keyboardSteer.runId, text, at: keyboardAt, steer };
        } else if (onSend(text, attachments, draftRevision.current) !== false) {
            setValue('');
            setAttachments([]);
        }
        setSlashTrigger(null);
        setAttachError(null);
    };

    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        const pending = pendingKeyboardSteer.current;
        if (e.key !== 'Control' && e.key !== 'Meta') pendingKeyboardSteer.current = null;
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' && e.repeat && !e.shiftKey) {
            // Keep a held send key from turning a queue action into a steer.
            pendingKeyboardSteer.current = pending;
            if (sendShortcut === 'enter' || e.ctrlKey || e.metaKey) e.preventDefault();
            return;
        }
        if (e.key === 'Escape' && (pickerOpen || attachMenuOpen || policyOpen)) {
            e.preventDefault();
            if (pickerOpen) { setPickerOpen(false); pickerRef.current?.focus(); }
            if (attachMenuOpen) { setAttachMenuOpen(false); attachBtnRef.current?.focus(); }
            if (policyOpen) { setPolicyOpen(null); policyRef.current?.querySelector<HTMLButtonElement>(`[data-policy="${policyOpen}"]`)?.focus(); }
            return;
        }
        if (e.key === 'Escape' && (branchPicker || document.querySelector('.task-list-chip-menu'))) return;
        // Mention popup owns navigation keys while open - Enter/Tab pick,
        // arrows move, Escape closes; everything else keeps typing.
        if (mention && totalMentionCount > 0) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                setMentionIdx((i) => (i + delta + totalMentionCount) % totalMentionCount);
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                const idx = Math.min(mentionIdx, totalMentionCount - 1);
                if (idx < matchedContextMentions.length) {
                    pickContextMention(matchedContextMentions[idx].id);
                } else {
                    pickMentionFile(mentionFiles[idx - matchedContextMentions.length]);
                }
                return;
            }
        }
        if (mention && e.key === 'Escape') {
            e.preventDefault();
            setMention(null);
            return;
        }
        if (skillMention && filteredSkillItems.length > 0) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                setSkillMentionIdx((i) => (i + delta + filteredSkillItems.length) % filteredSkillItems.length);
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pickSkillItem(filteredSkillItems[Math.min(skillMentionIdx, filteredSkillItems.length - 1)].name);
                return;
            }
        }
        if (skillMention && e.key === 'Escape') {
            e.preventDefault();
            setSkillMention(null);
            return;
        }
        if (slashTrigger && filteredSlashItems.length > 0) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                setSlashIdx((i) => (i + delta + filteredSlashItems.length) % filteredSlashItems.length);
                return;
            }
            if (e.key === 'Tab') {
                e.preventDefault();
                pickSlashItem(filteredSlashItems[Math.min(slashIdx, filteredSlashItems.length - 1)], 'complete');
                return;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                pickSlashItem(filteredSlashItems[Math.min(slashIdx, filteredSlashItems.length - 1)], 'submit');
                return;
            }
        }
        if (slashTrigger && e.key === 'Escape') {
            e.preventDefault();
            setSlashTrigger(null);
            return;
        }
        const offeredSuggestion = !followUp && !busy && !editDraft && !value.length && promptSuggestion?.trim()
            ? promptSuggestion.trim()
            : null;
        if (
            e.key === 'Tab'
            && !e.shiftKey
            && !e.altKey
            && !e.metaKey
            && !e.ctrlKey
            && offeredSuggestion
        ) {
            e.preventDefault();
            setValue(offeredSuggestion);
            onAcceptPromptSuggestion?.(offeredSuggestion);
            requestAnimationFrame(() => {
                const el = ref.current;
                if (el) {
                    el.focus();
                    el.setSelectionRange(offeredSuggestion.length, offeredSuggestion.length);
                }
            });
            return;
        }
        if (e.key === 'Escape' && offeredSuggestion && !stopping) {
            e.preventDefault();
            onDismissPromptSuggestion?.();
            return;
        }
        // User takeover of an in-flight suggestion: any key stops the
        // typewriter / pending auto-send and keeps the text on screen.
        if (typing) {
            clearInjectionTimers();
            injectedAppliedRef.current?.();
            if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) e.preventDefault();
            // Enter mid-typing only takes over - never sends a half-typed prompt.
            return;
        }
        if (sendBeatRef.current != null) {
            clearInjectionTimers();
            injectedAppliedRef.current?.();
            if (e.key === 'Enter' && !e.shiftKey) {
                // Send the completed prompt immediately instead of waiting
                // for the beat.
                e.preventDefault();
                submit();
            }
            return;
        }
        const wantsSend = sendShortcut === 'mod-enter'
            ? (e.key === 'Enter' && (e.ctrlKey || e.metaKey))
            : (e.key === 'Enter' && !e.shiftKey);
        if (wantsSend) {
            e.preventDefault();
            if (pending && keyboardSteer?.runId === pending.runId && e.timeStamp - pending.at <= 400
                && (!value.trim() || value.trim() === pending.text) && attachments.length === 0) {
                pending.steer();
            } else {
                submit(e.timeStamp);
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            // Escape exits edit mode first; only otherwise does it cancel a
            // live run (the composer-level handler mirrors the global one).
            // Escape exits edit mode first; only otherwise does it cancel a
            // live run - and only with an empty composer, so Escape never
            // kills a run the user is mid-steering (mirrors the button).
            if (editDraft) { if (!queuedEditPending) onCancelEdit?.(); }
            else if (stopping && !stopDisabled) onCancel();
        }
    };

    const hostAttachmentsApplied = useRef(onInjectedAttachmentsApplied);
    useLayoutEffect(() => { hostAttachmentsApplied.current = onInjectedAttachmentsApplied; });
    // Host-read attachments arriving from an explorer drag (attachUris flow).
    useEffect(() => {
        if (editingQueued || !injectedAttachments?.length) return;
        let cancelled = false;
        void (async () => {
            // A new attach always supersedes the previous inline error.
            setAttachError(null);
            // Normalize client-side: webp → png (local vision runtimes), and
            // PDFs → text/pages - files attached via the explorer menu and
            // palette command never pass through addFiles.
            const normalized: ComposerAttachment[] = [];
            for (const a of injectedAttachments) {
                try {
                    if (a.mimeType === 'application/pdf') {
                        if (!processPdfAttachment) continue;
                        normalized.push(...await processPdfAttachment(a));
                    } else if (a.mimeType === 'image/webp') {
                        const converted = await convertWebpToPng(a.dataBase64);
                        normalized.push({ ...a, mimeType: 'image/png', size: converted.size, dataBase64: converted.dataBase64 });
                    } else if (isImageMime(a.mimeType) && sniffImageMime(a.dataBase64) !== a.mimeType) {
                        if (!cancelled) setAttachError(t('attachUnsupported').replace('{name}', a.name));
                    } else {
                        normalized.push(a);
                    }
                } catch {
                    if (!cancelled) setAttachError(t('attachReadError').replace('{name}', a.name));
                }
            }
            if (cancelled) return;
            if (normalized.length) setAttachments((prev) => {
                const next = [...prev];
                let bytes = prev.reduce((sum, a) => sum + a.size, 0);
                let dropped = 0;
                for (const a of normalized) {
                    if (next.length >= ATTACH_MAX_COUNT || bytes + a.size > ATTACH_MAX_TOTAL_BYTES) {
                        dropped++;
                        continue;
                    }
                    next.push(a);
                    bytes += a.size;
                }
                if (dropped > 0) setAttachError(t('attachTooMany'));
                return next;
            });
            hostAttachmentsApplied.current?.(injectedAttachments);
        })();
        return () => { cancelled = true; };
    }, [injectedAttachments, editingQueued, processPdfAttachment]);

    // Host-side attachment rejections render inline in the composer (with the
    // same auto-dismiss as local errors) - never as chat bubbles.  Keyed by
    // id so each host post displays exactly once, never a stale repeat.
    useEffect(() => {
        if (!hostError) return;
        // Host posts i18n KEYS in valueKey (value is always ''); tf/tOrRaw
        // resolves a known key and passes unknown text through unchanged.
        setAttachError(tf(hostError.valueKey || hostError.value, hostError.params));
        onHostErrorApplied?.();
    }, [hostError, onHostErrorApplied]);

    // Paste image data from clipboard.
    const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        // Pasted content takes over an in-flight suggestion - the typewriter
        // would otherwise clobber it on its next tick.
        if (typing || sendBeatRef.current != null) {
            clearInjectionTimers();
            injectedAppliedRef.current?.();
        }
        const items = e.clipboardData?.items;
        if (!items) return;
        const files: File[] = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file) files.push(file);
            }
        }
        if (files.length > 0) {
            e.preventDefault();
            void addFiles(files);
        }
    };

    const activeEngineIcon = !onSelectEngine
        ? (activeEngine && activeEngine !== 'xratu'
            ? <ProviderIcon id={activeEngine} label={engineLabel ?? activeEngine} />
            : availableEngines && availableEngines.length > 0
                ? <XratuLogo size={16} className="provider-brand-icon composer-engine-logo" />
                : modelProvider && <ProviderIcon id={modelProvider.id} label={modelProvider.label} />)
        : (modelProvider && <ProviderIcon id={modelProvider.id} label={modelProvider.label} />);
    const activeSpeedLabel = fastMode
        ? t('speedTierFast')
        : serviceTier === 'ultrafast'
            ? t('speedTierUltrafast')
            : serviceTier === 'fast'
                ? t('speedTierFast')
                : null;
    const speedFooterOptions: readonly string[] = onToggleFastMode
        ? ['fast']
        : (onSelectServiceTier && availableServiceTiers && availableServiceTiers.length > 1)
            ? availableServiceTiers.filter((tier) => tier !== 'standard')
            : [];
    const activeSpeedValue: string | null = onToggleFastMode
        ? (fastMode ? 'fast' : null)
        : (serviceTier && serviceTier !== 'standard' ? serviceTier : null);

    return (
        <div ref={inputBarRef} className={`input-bar${followUp ? ' is-follow-up' : ''}${engineOpen || pickerOpen || policyOpen || branchPicker || slashTrigger ? ' menu-open' : ''}${attachMenuCollapsed ? ' attachment-menu-collapsed' : ''}`}>
            {(showSummary || proxySlot || statusSlot || onTogglePlan || onToggleYolo) && <div className="composer-prelude">
                {showSummary && <dl className="composer-summary">
                    <div className="composer-summary-item composer-summary-model">
                        <dt className="sr-only">{t('pickModel')}</dt>
                        {activeEngineIcon}
                        <dd dir="ltr" title={(selectedModel && (modelDisplayNames?.[selectedModel] ?? selectedModel)) || t('modelPlaceholder')}>
                            {(selectedModel && (modelDisplayNames?.[selectedModel] ?? selectedModel)) || t('modelPlaceholder')}
                        </dd>
                    </div>
                    <div className="composer-summary-item">
                        <dt className="sr-only">{t('thinkingLevel')}</dt>
                        <Brain size={12} aria-hidden="true" />
                        <dd>{modelCapabilities?.[selectedModel ?? '']?.noReasoning === true ? t('thinkingNone') : activeThinking ? thinkingLabel(activeThinking) : t('thinkingDefault')}</dd>
                    </div>
                    {activeSpeedLabel && (
                        <div className="composer-summary-item">
                            <dt className="sr-only">{t('speedTierLabel')}</dt>
                            <Zap size={12} aria-hidden="true" />
                            <dd>{activeSpeedLabel}</dd>
                        </div>
                    )}
                </dl>}
                {proxySlot}
                {statusSlot && <div className="composer-status">{statusSlot}</div>}
                {showSummary && <dl className="composer-summary-permission">
                    {onTogglePlan && <div className="composer-summary-item">
                        <dt className="sr-only">{t('surfaceModeControl')}</dt>
                        {planMode ? <ListChecks size={12} aria-hidden="true" /> : <Wrench size={12} aria-hidden="true" />}
                        <dd>{t(planMode ? 'surfacePlan' : 'surfaceBuild')}</dd>
                    </div>}
                    <div className="composer-summary-item">
                        <dt className="sr-only">{t('surfacePermissionControl')}</dt>
                        <Shield size={12} aria-hidden="true" />
                        <dd>{summaryPermissionLabel ?? t(yolo === null ? 'surfacePermissionControl' : yolo ? 'surfaceAutoApprove' : 'surfaceAskFirst')}</dd>
                    </div>
                </dl>}
                {(onTogglePlan || onToggleYolo) && <div className="composer-policies" ref={policyRef} onKeyDown={(event) => {
                    if (event.key === 'Escape' && policyOpen) { event.preventDefault(); event.stopPropagation(); setPolicyOpen(null); policyRef.current?.querySelector<HTMLButtonElement>(`[data-policy="${policyOpen}"]`)?.focus(); }
                    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && policyOpen) {
                        const items = [...(policyRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)') ?? [])];
                        const index = items.indexOf(document.activeElement as HTMLButtonElement);
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
                        event.preventDefault(); items[next]?.focus();
                    }
                }}>
                    {onTogglePlan && <button type="button" className="composer-policy" data-policy="mode" disabled={policyDisabled} aria-haspopup="menu" aria-expanded={policyOpen === 'mode'} onClick={() => setPolicyOpen(policyOpen === 'mode' ? null : 'mode')} title={t(planMode ? 'planControlHint' : 'buildControlHint')}>
                        {planMode ? <ListChecks size={12} /> : <Wrench size={12} />}<span>{t(planMode ? 'surfacePlan' : 'surfaceBuild')}</span><ChevronDown size={10} />
                    </button>}
                    <button type="button" className={`composer-policy${yolo ? ' automatic' : ''}`} data-policy="approval" disabled={yolo === null && !permissionOptions} aria-haspopup="menu" aria-expanded={policyOpen === 'approval'} onClick={() => setPolicyOpen(policyOpen === 'approval' ? null : 'approval')} title={t(yolo === null ? 'surfacePermissionControl' : yolo ? 'autoControlHint' : 'askControlHint')}>
                        <Shield size={12} /><span>{(planMode && !onTogglePlan ? summaryPermissionLabel : undefined) ?? permissionOptions?.find(option => option.value === permissionValue)?.label ?? t(yolo === null ? 'surfacePermissionControl' : yolo ? 'surfaceAutoApprove' : 'surfaceAskFirst')}</span><ChevronDown size={10} />
                    </button>
                    {policyOpen && <div className="composer-policy-menu" role="menu" aria-label={t(policyOpen === 'mode' ? 'surfaceModeControl' : 'surfacePermissionControl')}>
                        {policyOpen === 'approval' && permissionOptions ? permissionOptions.map((option) => <button type="button" key={option.value} role="menuitemradio" disabled={policyDisabled} aria-checked={permissionValue === option.value} onClick={() => {
                            onSelectPermission?.(option.value);
                            setPolicyOpen(null); policyRef.current?.querySelector<HTMLButtonElement>('[data-policy="approval"]')?.focus();
                        }}><span>{option.label}</span>{permissionValue === option.value && <Check size={12} />}</button>) : [false, true].map((enabled) => <button type="button" key={String(enabled)} role="menuitemradio" aria-checked={(policyOpen === 'mode' ? planMode : yolo) === enabled} onClick={() => {
                            const current = policyOpen === 'mode' ? planMode : yolo;
                            if (current !== null && current !== enabled) (policyOpen === 'mode' ? onTogglePlan : onToggleYolo)?.();
                            setPolicyOpen(null); policyRef.current?.querySelector<HTMLButtonElement>(`[data-policy="${policyOpen}"]`)?.focus();
                        }}><span>{t(policyOpen === 'mode' ? enabled ? 'surfacePlan' : 'surfaceBuild' : enabled ? 'surfaceAutoApprove' : 'surfaceAskFirst')}</span>{(policyOpen === 'mode' ? planMode : yolo) === enabled && <Check size={12} />}</button>)}
                        {policyOpen === 'approval' && clearSessionApprovals && <button type="button" role="menuitem" onClick={() => {
                            clearSessionApprovals.onClear();
                            setPolicyOpen(null);
                            policyRef.current?.querySelector<HTMLButtonElement>('[data-policy="approval"]')?.focus();
                        }}>{clearSessionApprovals.label}</button>}
                    </div>}
                </div>}
            </div>}

            <div
                className={`composer${typing ? ' is-typing' : ''}${editDraft ? ' is-editing' : ''}${attachments.length > 0 ? ' has-attachments' : ''}${value.trim() ? ' has-draft' : ''}`}
                ref={composerRef}
                onClick={(event) => {
                    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, [role="menu"], [role="listbox"]')) return;
                    ref.current?.focus();
                }}
            >
                {recoveryDrafts.map(draft => <div className="composer-edit-banner" key={draft.id}>
                    <span dir="auto">{draft.missingNames.length ? tf('composerRecoveryMissing', { names: draft.missingNames.join(', ') }) : (draft.value || draft.attachments.map(file => file.name).join(', ')).slice(0, 80)}</span>
                    {(draft.value || draft.attachments.length > 0) && <button type="button" className="settings-ghost-action" disabled={editingQueued} onClick={() => recoverDraft(draft)}><span>{t('composerRecoverDraft')}</span></button>}
                    <button type="button" className="composer-edit-cancel" aria-label={t('notifDismiss')} onClick={() => setRecoveryDrafts(previous => previous.filter(entry => entry.id !== draft.id))}><X size={12} /></button>
                </div>)}
                {editDraft && (
                    <div className="composer-edit-banner">
                        <PencilLine size={12} aria-hidden="true" />
                        <span>{t(editingQueued ? 'steerEditQueued' : 'editRewindHint')}</span>
                        <button
                            type="button"
                            className="composer-edit-cancel"
                            onClick={onCancelEdit}
                            disabled={queuedEditPending}
                            aria-label={t('editCancel')}
                            title={t('editCancel')}
                        >
                            <X size={12} />
                        </button>
                    </div>
                )}
                <label htmlFor={inputId} className="sr-only">
                    {inputLabel}
                </label>
                {attachments.length > 0 && (
                    <div className="attach-chips xratu-attach-strip">
                        {attachments.map((a) => {
                            const isPhoto = !a.path && a.mimeType.startsWith('image/');
                            const visionDoubt = modelVisionCapable === false && isImageMime(a.mimeType);
                            if (isPhoto) {
                                const src = `data:${a.mimeType};base64,${a.dataBase64}`;
                                return (
                                    <span key={a.id} className="attach-chip xratu-attach-photo" title={a.name}>
                                        <button
                                            type="button"
                                            className="xratu-attach-photo-btn"
                                            aria-label={a.name}
                                            onClick={() => setLightboxImage({ src, name: a.name })}
                                        >
                                            <img className="attach-chip-thumb xratu-attach-photo-img" src={src} alt={a.name} />
                                        </button>
                                        {visionDoubt && (
                                            <span
                                                className="attach-chip-warn xratu-attach-photo-warn"
                                                title={t('attachVisionWarn')}
                                                aria-label={t('attachVisionWarn')}
                                            >
                                                <TriangleAlert size={11} />
                                            </span>
                                        )}
                                        {!editingQueued && (
                                            <button
                                                type="button"
                                                className="attach-chip-remove xratu-attach-photo-remove"
                                                onClick={() => removeAttachment(a.id)}
                                                aria-label={t('removeAttachment')}
                                                title={t('removeAttachment')}
                                            >
                                                <X size={11} />
                                            </button>
                                        )}
                                    </span>
                                );
                            }
                            const displayName = a.path ?? a.name;
                            const ext = displayName.includes('.') ? displayName.split('.').pop()?.toUpperCase().slice(0, 5) : undefined;
                            return (
                                <span key={a.id} className={`attach-chip xratu-attach-file${a.path ? ' attach-chip-ref' : ''}`} title={displayName}>
                                    <span className="attach-chip-icon xratu-attach-file-icon" title={a.path ? t('refChipTitle') : undefined}>
                                        {a.path ? <Link size={13} /> : <File size={13} />}
                                    </span>
                                    <span className="xratu-attach-file-meta">
                                        <span className="attach-chip-name" dir="ltr">{displayName}</span>
                                        <span className="xratu-attach-file-sub" dir="ltr">
                                            {ext && <span>{ext}</span>}
                                            {a.size > 0 && <span className="attach-chip-size">{fmtCompact(a.size)}</span>}
                                        </span>
                                    </span>
                                    {!editingQueued && (
                                        <button
                                            type="button"
                                            className="attach-chip-remove"
                                            onClick={() => removeAttachment(a.id)}
                                            aria-label={t('removeAttachment')}
                                            title={t('removeAttachment')}
                                        >
                                            <X size={11} />
                                        </button>
                                    )}
                                </span>
                            );
                        })}
                    </div>
                )}
                {lightboxImage && typeof document !== 'undefined' && createPortal(
                    <div
                        className="xratu-lightbox-backdrop"
                        role="dialog"
                        aria-modal="true"
                        aria-label={lightboxImage.name}
                        onClick={(ev) => { if (ev.target === ev.currentTarget) setLightboxImage(null); }}
                    >
                        <div className="xratu-lightbox-frame">
                            <button
                                type="button"
                                className="ghost-btn small xratu-lightbox-close"
                                aria-label={t('editCancel')}
                                onClick={() => setLightboxImage(null)}
                            >
                                <X size={16} />
                            </button>
                            <img src={lightboxImage.src} alt={lightboxImage.name} />
                        </div>
                    </div>,
                    document.body,
                )}
                {attachError && (
                    <p className="attach-error" role="alert">{attachError}</p>
                )}
                {(() => {
                    const offeredSuggestion = !followUp && !busy && !editDraft && !value.length && promptSuggestion?.trim()
                        ? promptSuggestion.trim()
                        : null;
                    return (
                        <div className="composer-input-row">
                            <ComposerTextarea
                                id={inputId}
                                ref={ref}
                                placeholder={
                                    placeholderOverride
                                    ?? followUp?.placeholder
                                    ?? (busy && sendWhileBusy
                                        ? t((queueWhileBusy ?? activeEngine === 'opencode') ? 'inputPlaceholderQueued' : 'inputPlaceholderBusy')
                                        : offeredSuggestion ? '' : t('inputPlaceholder'))
                                }
                                value={value}
                                maxLength={textLimit}
                                autoFocus={autoFocus ?? !followUp}
                                onFocus={() => setAttachMenuCollapsed(false)}
                                onBlur={() => { pendingKeyboardSteer.current = null; }}
                                onChange={onValueChange}
                                onKeyDown={onKeyDown}
                                readOnly={editingQueued && queuedEditPending}
                                onPaste={editingQueued || !allowAttachments ? undefined : onPaste}
                                aria-label={inputLabel}
                            />
                            {offeredSuggestion && (
                                <div className="composer-suggestion-overlay" dir="auto">
                                    <span className="composer-suggestion-text">{offeredSuggestion}</span>
                                    <span className="composer-suggestion-suffix" dir="ltr">
                                        <button
                                            type="button"
                                            className="composer-suggestion-tab"
                                            onMouseDown={(ev) => { if (ev.button === 0) ev.preventDefault(); }}
                                            onClick={() => {
                                                setValue(offeredSuggestion);
                                                onAcceptPromptSuggestion?.(offeredSuggestion);
                                                requestAnimationFrame(() => {
                                                    const el = ref.current;
                                                    if (el) {
                                                        el.focus();
                                                        el.setSelectionRange(offeredSuggestion.length, offeredSuggestion.length);
                                                    }
                                                });
                                            }}
                                            aria-label={offeredSuggestion}
                                            title={offeredSuggestion}
                                        >
                                            <kbd className="xratu-kbd-outline">{`⇥ ${t('promptSuggestionTabHint')}`}</kbd>
                                        </button>
                                    </span>
                                </div>
                            )}
                        </div>
                    );
                })()}
                <div className="composer-actions">
                {allowAttachments && <div className="composer-attach">
                    <button
                        type="button"
                        className="attach-btn"
                        disabled={editingQueued}
                        ref={attachBtnRef}
                        onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
                        onClick={() => {
                            setAttachMenuCollapsed((composerRef.current?.querySelector('.composer-actions')?.getBoundingClientRect().height ?? 36) < 2);
                            setAttachMenuOpen((open) => !open);
                        }}
                        aria-haspopup="menu"
                        aria-expanded={attachMenuOpen}
                        aria-label={t('attachMenuAria')}
                        title={t('attachMenuAria')}
                    >
                        <Plus size={14} />
                    </button>
                    {attachMenuOpen && (
                        <div className="attach-menu" role="menu" aria-label={t('attachMenuAria')}>
                            <button
                                type="button"
                                role="menuitem"
                                className="attach-menu-item"
                                onClick={() => {
                                    setAttachMenuOpen(false);
                                    // Insert a literal `@` at the caret - the
                                    // popup then behaves exactly like typed @.
                                    const el = ref.current;
                                    const at = el ? (el.selectionStart ?? value.length) : value.length;
                                    const end = el ? (el.selectionEnd ?? at) : at;
                                    const before = value.slice(0, at);
                                    const start = at + (before && !/\s$/.test(before) ? 1 : 0);
                                    const next = `${before.padEnd(start, ' ')}@${value.slice(end)}`;
                                    setValue(next);
                                    setMention({ start, caret: start + 1, query: '' });
                                    requestAnimationFrame(() => {
                                        if (el) {
                                            el.focus();
                                            el.setSelectionRange(start + 1, start + 1);
                                        }
                                    });
                                }}
                            >
                                <Link size={13} />
                                <span>{t('attachRefMenu')}</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="attach-menu-item"
                                onClick={() => {
                                    setAttachMenuOpen(false);
                                    fileInputRef.current?.click();
                                }}
                            >
                                <Paperclip size={13} />
                                <span>{t('attachFiles')}</span>
                            </button>
                        </div>
                    )}
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept={[
                            'image/png,image/jpeg',
                            !attachmentLimits && 'image/webp,image/gif,application/pdf',
                            'text/*', ...Array.from(ATTACH_TEXT_EXTENSIONS, ext => `.${ext}`),
                        ].filter(Boolean).join(',')}
                        multiple
                        className="sr-only"
                        onChange={(e) => {
                            if (e.target.files && e.target.files.length > 0) {
                                setAttachMenuCollapsed(false);
                                void addFiles(e.target.files);
                            }
                            e.target.value = '';
                        }}
                        aria-label={t('attachFiles')}
                    />
                </div>}

                {!followUp && <div className="composer-chips">
                    {onSelectEngine && <div className="composer-engine-picker" dir="ltr" title={t('engineSwitchHint')}><Dropdown side="top" showCaret={false} leadingIcon={<Cpu size={14} aria-hidden="true" />} onOpenChange={setEngineOpen} label={t('enginesTitle')} value={activeEngine ?? 'xratu'} disabled={engineSwitchDisabled} options={[{ value: 'xratu', label: t('engineXratu') }, { value: 'opencode', label: t('engineOpenCode') }]} onChange={value => { if (value !== activeEngine) onSelectEngine(value as 'xratu' | 'opencode'); }} /></div>}
                    <button
                        type="button"
                        className="chip-btn picker-chip"
                        ref={pickerRef}
                        disabled={modelPickerDisabled}
                        onClick={() => {
                            if (onOpenModelSettings) { onOpenModelSettings(); return; }
                            if (!pickerOpen) onOpenModelPicker?.();
                            setPickerOpen(!pickerOpen);
                        }}
                        aria-expanded={onOpenModelSettings ? undefined : pickerOpen}
                        aria-haspopup={onOpenModelSettings ? 'dialog' : undefined}
                        aria-busy={selectingModel || undefined}
                        aria-label={t('pickModel')}
                        title={t('pickModel')}
                    >
                        {activeEngineIcon ?? (!onSelectEngine && <Cpu size={14} />)}
                        {engineLabel && !onSelectEngine && <span className="composer-engine" dir="ltr">{engineLabel}</span>}
                        <span dir="ltr" className="chip-model-name" title={selectedModel ?? undefined}>
                            {(selectedModel && (modelDisplayNames?.[selectedModel] ?? selectedModel)) || t(onOpenModelSettings ? 'pickModel' : 'modelPlaceholder')}
                        </span>
                        {activeThinking && modelCapabilities?.[selectedModel ?? '']?.noReasoning !== true && (
                            <span
                                className={`chip-think lvl-${activeThinking}`}
                                title={t('thinkingLevel')}
                            >
                                <Brain size={14} />
                                {thinkingLabel(activeThinking)}
                            </span>
                        )}
                        {activeSpeedLabel && (
                            <span
                                className="chip-speed"
                                title={t('speedTierLabel')}
                            >
                                <Zap size={12} fill="currentColor" aria-hidden="true" />
                                {activeSpeedLabel}
                            </span>
                        )}
                    </button>
                    {/* Non-clickable context usage meter with hover stats card (no native tooltip). */}
                    {showContextMeter && (
                        <span
                            ref={ctxMeterRef}
                            className="ctx-wrap tok-meter-static"
                            role="status"
                            aria-label={`${t('ctxMeterLabel')}: ${fmtCompact(usedTokens)} / ${fmtWindow(limit)} (${Math.round(usagePercent)}%)`}
                            onMouseEnter={showCtxHover}
                            onMouseLeave={hideCtxHover}
                        >
                            <span className="tok-meter tok-meter-display">
                                <svg className="tok-ring" viewBox="0 0 20 20" aria-hidden="true">
                                    <circle className="tok-ring-bg" cx="10" cy="10" r="8" />
                                    <circle
                                        className={`tok-ring-fill${usagePercent > 90 ? ' danger' : usagePercent > 70 ? ' warn' : ''}`}
                                        cx="10" cy="10" r="8"
                                        strokeDasharray={`${(Math.min(usagePercent / 100, 1) * RING_CIRC).toFixed(2)} ${RING_CIRC.toFixed(2)}`}
                                    />
                                </svg>
                                <span className="tok-pct" dir="ltr">
                                    ({Math.round(usagePercent)}%)
                                </span>
                                <span className="tok-text" dir="ltr">
                                    {fmtCompact(usedTokens)}
                                </span>
                            </span>
                            {ctxHoverPos && typeof document !== 'undefined' && createPortal(
                                <div
                                    className="xratu-ctx-hover-card"
                                    style={{ left: `${ctxHoverPos.left}px`, bottom: `${ctxHoverPos.bottom}px` }}
                                >
                                    <div className="xratu-ctx-hover-head">
                                        <span>{t('ctxMeterLabel')}</span>
                                        <strong dir="ltr">{Math.round(usagePercent)}%</strong>
                                    </div>
                                    <div className="xratu-ctx-hover-rows" dir="ltr">
                                        <div className="xratu-ctx-hover-row">
                                            <span>{getLocale() === 'fa' ? 'مصرف شده' : 'Used'}</span>
                                            <span>{fmtCompact(usedTokens)} / {fmtWindow(limit)}</span>
                                        </div>
                                        <div className="xratu-ctx-hover-row">
                                            <span>{getLocale() === 'fa' ? 'حداکثر کانتکست' : 'Max context'}</span>
                                            <span>{fmtWindow(limit)} ({limit.toLocaleString()})</span>
                                        </div>
                                        {usage && (
                                            <>
                                                <div className="xratu-ctx-hover-row">
                                                    <span>{getLocale() === 'fa' ? 'ورودی' : 'Input'}</span>
                                                    <span>{fmtCompact(usage.input_tokens ?? 0)}</span>
                                                </div>
                                                <div className="xratu-ctx-hover-row">
                                                    <span>{getLocale() === 'fa' ? 'خروجی' : 'Output'}</span>
                                                    <span>{fmtCompact(usage.output_tokens ?? 0)}</span>
                                                </div>
                                                {(usage.cached_tokens ?? 0) > 0 && (
                                                    <div className="xratu-ctx-hover-row">
                                                        <span>{getLocale() === 'fa' ? 'کش شده' : 'Cached'}</span>
                                                        <span>{fmtCompact(usage.cached_tokens ?? 0)}</span>
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                    {cliQuota && cliQuota.windows.length > 0 && (
                                        <div className="xratu-ctx-hover-quota">
                                            <CliQuotaBars quota={cliQuota} language={getLocale()} compact />
                                        </div>
                                    )}
                                </div>,
                                ctxMeterRef.current?.closest('.desktop-app, .app') ?? document.body,
                            )}
                        </span>
                    )}
                    </div>}
                    <div className="composer-buttons">
                        <button
                            type="button"
                            className={`send-btn${stopping ? ' is-stop' : ''}`}
                            onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
                            onClick={stopping ? onCancel : () => submit()}
                            disabled={stopping ? stopDisabled : !canSend}
                            aria-label={sendLabelOverride ?? followUp?.sendLabel ?? (stopping ? t('stopAria') : editingQueued ? t('steerSaveQueued') : editDraft ? t('editSave') : t('sendAria'))}
                            title={sendLabelOverride ?? followUp?.sendLabel ?? (stopping ? t('stopTitle') : editingQueued ? t('steerSaveQueued') : modelSelectionRequired ? t('engineModelMissing') : editDraft ? t('editSave') : t('sendTitle'))}
                        >
                            {stopping ? <Square size={12} /> : editingQueued ? <Check size={15} /> : editDraft ? <RefreshCw size={14} /> : <Send size={15} />}
                        </button>
                    </div>
                </div>
            </div>

            <AnimatePresence>
            {pickerOpen && (
                <ComposerModelPicker
                    key="composer-model-picker"
                    popupRef={popRef} engine={activeEngine ?? 'xratu'} models={models} names={modelDisplayNames}
                    capabilities={modelCapabilities} windows={modelWindows} selected={selectedModel} pings={modelPings}
                    refreshing={refreshing} onRefresh={onRefreshModels} onPing={onPingModel} onSelect={onSelectModel}
                    formatWindow={fmtWindow} selectionDisabled={false}
                    pickerCredentials={pickerCredentials} activePickerCredential={activePickerCredential}
                    providerModels={providerModels} selectingModel={selectingModel} modelSelectionError={modelSelectionError}
                    modelFavorites={modelFavorites} showFavorites={showModelFavorites}
                    availableEngines={availableEngines} cliEngineCustomModels={cliEngineCustomModels}
                    cliEngineModels={cliEngineModels} opencodeFreeOnly={opencodeFreeOnly}
                    onToggleOpenCodeFreeOnly={onToggleOpenCodeFreeOnly} localRuntimes={localRuntimes}
                    onBrowseProvider={onBrowseProvider} onToggleModelFavorite={onToggleModelFavorite}
                    onSelectEngineModel={onSelectEngineModel}
                    onSwitchEngine={onSwitchEngine}
                    onSelectLocalRuntimeModel={onSelectLocalRuntimeModel}
                    onAddConnection={onAddConnection ? () => { setPickerOpen(false); onAddConnection(); } : undefined}
                    addConnectionLabel={addConnectionLabel}
                    headerRight={speedFooterOptions.length > 0 ? (
                        <div className="xratu-picker-oc-filter xratu-picker-speed-group" role="radiogroup" aria-label={t('speedTierLabel')}>
                            {[null, ...speedFooterOptions].map((lvl) => {
                                const isActive = activeSpeedValue === lvl;
                                const label = lvl === null
                                    ? t('speedTierStandard')
                                    : lvl === 'ultrafast'
                                        ? t('speedTierUltrafast')
                                        : t('speedTierFast');
                                return (
                                    <button
                                        key={lvl ?? 'standard'}
                                        type="button"
                                        role="radio"
                                        aria-checked={isActive}
                                        disabled={selectingModel}
                                        className={`xratu-picker-oc-chip${isActive ? ' is-active' : ''}`}
                                        onClick={() => {
                                            if (onToggleFastMode) {
                                                const next = lvl === 'fast';
                                                if (next !== Boolean(fastMode)) onToggleFastMode();
                                                return;
                                            }
                                            onSelectServiceTier?.((lvl as CliServiceTier | null) ?? 'standard');
                                        }}
                                    >
                                        {lvl !== null && <Zap size={11} fill={isActive ? 'currentColor' : 'none'} aria-hidden="true" />}
                                        <span>{label}</span>
                                    </button>
                                );
                            })}
                        </div>
                    ) : undefined}
                    footer={<>
                        {selectedModel && onSetThinkingLevel && modelCapabilities?.[selectedModel]?.noReasoning !== true && (
                            <div className="thinking-row" role="radiogroup" aria-label={t('thinkingLevel')}>
                                <span className="thinking-row-label">
                                    <Brain size={14} />
                                    <span>{t('thinkingLevel')}</span>
                                </span>
                                <ThinkingSegControl
                                    options={thinkingOptions}
                                    activeThinking={activeThinking}
                                    disabled={selectingModel}
                                    defaultLabel={t('thinkingDefault')}
                                    optionLabel={thinkingLabel}
                                    isKnownLevel={(lvl) => Object.prototype.hasOwnProperty.call(THINKING_KEYS, lvl)}
                                    onSelect={onSetThinkingLevel}
                                />
                            </div>
                        )}
                        {modelPickerFooter}
                    </>}
                />
            )}
            </AnimatePresence>
            {mention && (
                <div className="model-pop mention-pop" role="listbox" aria-label={t('fileSearchAria')}>
                    <div className="mention-head">
                        <Link size={12} />
                        <span>{t('attachRefMenu')}</span>
                        <span className="mention-query" dir="ltr">@{mention.query}</span>
                    </div>
                    <div className="mention-list">
                        {matchedContextMentions.map((ctx, i) => (
                            <button
                                key={`ctx:${ctx.id}`}
                                type="button"
                                role="option"
                                aria-selected={i === mentionIdx}
                                className={`mention-item${i === mentionIdx ? ' selected' : ''}`}
                                onMouseEnter={() => setMentionIdx(i)}
                                onMouseDown={(e) => {
                                    e.preventDefault();
                                    pickContextMention(ctx.id);
                                }}
                            >
                                <span className="mention-item-name" dir="ltr">@{ctx.id}</span>
                                <span className="mention-item-dir" dir="auto">{ctx.description}</span>
                            </button>
                        ))}
                        {totalMentionCount === 0 && (
                            <p className="model-empty">
                                {workspaceFileStatus === 'unavailable' ? t('attachFileListUnavailable')
                                    : workspaceFiles == null ? t('fileListLoading') : t('noFilesFound')}
                            </p>
                        )}
                        {mentionFiles.map((p, idx) => {
                            const i = matchedContextMentions.length + idx;
                            return (
                                <button
                                    key={p}
                                    type="button"
                                    role="option"
                                    aria-selected={i === mentionIdx}
                                    className={`mention-item${i === mentionIdx ? ' selected' : ''}`}
                                    onMouseEnter={() => setMentionIdx(i)}
                                    onMouseDown={(e) => {
                                        // preventDefault keeps the textarea
                                        // focused (the pick repositions its caret).
                                        e.preventDefault();
                                        pickMentionFile(p);
                                    }}
                                >
                                    <span className="mention-item-name" dir="ltr">
                                        {p.slice(p.lastIndexOf('/') + 1)}
                                    </span>
                                    {p.includes('/') && (
                                        <span className="mention-item-dir" dir="ltr">
                                            {p.slice(0, p.lastIndexOf('/'))}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                        {workspaceFileStatus === 'truncated' && <p className="model-empty">{t('attachFileListTruncated')}</p>}
                    </div>
                </div>
            )}
            {skillMention && (
                <div className="model-pop mention-pop" role="listbox" aria-label={skillMenuHeading ?? 'Agent skills'}>
                    <div className="mention-head">
                        <Wrench size={12} />
                        <span>{skillMenuHeading ?? 'Agent skills'}</span>
                        <span className="mention-query" dir="ltr">${skillMention.query}</span>
                    </div>
                    <div className="mention-list">
                        {filteredSkillItems.length === 0 && (
                            <p className="model-empty">{skillNoMatches ?? 'No matching skills.'}</p>
                        )}
                        {filteredSkillItems.map((skill, i) => (
                            <button
                                key={skill.name}
                                type="button"
                                role="option"
                                aria-selected={i === skillMentionIdx}
                                className={`mention-item${i === skillMentionIdx ? ' selected' : ''}`}
                                onMouseEnter={() => setSkillMentionIdx(i)}
                                onMouseDown={(e) => {
                                    e.preventDefault();
                                    pickSkillItem(skill.name);
                                }}
                            >
                                <span className="mention-item-name" dir="ltr">${skill.name}</span>
                                {skill.description && (
                                    <span className="mention-item-dir" dir="auto">{skill.description}</span>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            )}
            {slashTrigger && (
                <div className="model-pop mention-pop slash-pop" role="listbox" aria-label={slashMenuHeading ?? 'Slash commands'}>
                    <div className="mention-head slash-pop-head">
                        <Terminal size={12} aria-hidden="true" />
                        <span>{slashMenuHeading ?? 'Slash commands'}</span>
                        <span className="slash-pop-query" dir={slashTrigger.typedPersian || (getLocale() === 'fa' && !slashTrigger.query) ? 'rtl' : 'ltr'}>
                            <bdi>/{slashTrigger.query}</bdi>
                        </span>
                        <span className="slash-pop-keys" aria-hidden="true"><bdi dir="ltr">Tab · ↵</bdi></span>
                    </div>
                    <div className="mention-list slash-pop-list" ref={slashListRef}>
                        {filteredSlashItems.length === 0 && (
                            <p className="model-empty">{slashNoMatches ?? 'No matching slash commands.'}</p>
                        )}
                        {filteredSlashItems.map((cmd, i) => {
                            const isFa = getLocale() === 'fa';
                            const showPersianPrimary = Boolean(cmd.faName && (isFa || slashTrigger.typedPersian));
                            const primaryToken = showPersianPrimary ? cmd.faName! : cmd.name;
                            const secondaryToken = showPersianPrimary ? cmd.name : (cmd.faName ?? null);
                            const hint = isFa ? (cmd.argHintFa ?? cmd.argHintEn) : cmd.argHintEn;
                            const desc = isFa ? cmd.descriptionFa : cmd.descriptionEn;
                            return (
                                <button
                                    key={cmd.id}
                                    type="button"
                                    role="option"
                                    aria-selected={i === slashIdx}
                                    className={`slash-item${i === slashIdx ? ' selected' : ''}`}
                                    onMouseEnter={() => setSlashIdx(i)}
                                    onMouseDown={(e) => {
                                        e.preventDefault();
                                        pickSlashItem(cmd, 'submit');
                                    }}
                                >
                                    <span className="slash-item-main">
                                        <span className="slash-item-cmd-row">
                                            <span className="slash-item-name">
                                                <bdi dir={showPersianPrimary ? 'rtl' : 'ltr'}>/{primaryToken}</bdi>
                                            </span>
                                            {hint && (
                                                <span className="slash-item-args" dir="auto">{hint}</span>
                                            )}
                                            {(secondaryToken || cmd.badge) && (
                                                <span className="slash-item-meta">
                                                    {secondaryToken && (
                                                        <span className="slash-item-alt">
                                                            <bdi dir={showPersianPrimary ? 'ltr' : 'rtl'}>/{secondaryToken}</bdi>
                                                        </span>
                                                    )}
                                                    {cmd.badge && (
                                                        <span className={`slash-item-badge is-${cmd.category}`}>{cmd.badge}</span>
                                                    )}
                                                </span>
                                            )}
                                        </span>
                                        <span className="slash-item-desc" dir={isFa ? 'rtl' : 'ltr'}>{desc}</span>
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>
            )}
            {branchPicker}
        </div>
    );
}
