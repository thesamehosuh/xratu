import { forwardRef, useEffect, useRef, type ReactNode, type Ref } from 'react';
import { ChevronUp, Laptop, Link, Unlink } from 'lucide-react';
import type { ChatMessage, ReviewChange, ConnectionStatus, OpenDiffEdit, SecretRequestAnswerCallback } from '../transcriptTypes';
import { MessageItem, type MessageDelegation, type TaskListView } from './MessageItem';
import type { TranscriptPrefs } from '../transcriptPrefs';
import { getLocale, t } from '../i18n';

interface MessageListProps {
    messages: ChatMessage[];
    onScroll: () => void;
    className?: string;
    ariaLabel?: string;
    /** Ref to the inner content wrapper - the host's ResizeObserver watches
     *  it so pill expand/collapse (content growth inside a fixed-height
     *  scroller) can keep the view pinned to the bottom. */
    contentRef?: Ref<HTMLDivElement>;
    tabIndex?: number;
    emptyState?: ReactNode;
    messageDetails?: ReadonlyMap<string, ReactNode>;
    messageFooters?: ReadonlyMap<string, ReactNode>;
    messageDelegations?: ReadonlyMap<string, MessageDelegation>;
    managedWork?: ReadonlyMap<string, ReadonlyMap<string, ReactNode>>;
    endContent?: ReactNode;
    renderAssistantMarkdown?: (text: string) => string;
    directionOfText?: (text: string) => 'ltr' | 'rtl' | 'auto';
    onApprovalDecision?: (
        approvalId: string,
        decisions: Record<string, boolean>,
        sessionApprove?: boolean,
        feedback?: string,
        allowProject?: boolean,
    ) => void | Promise<boolean>;
    /** Answer a decision card (pick / free text / dismiss). */
    onDecisionResponse?: (decisionId: string, answer?: string, dismissed?: boolean) => void;
    /** Answer or decline a private secret request card (`request_secret`). */
    onSecretRequestAnswer?: SecretRequestAnswerCallback;
    /** Regenerate the last exchange (last assistant bubble only). */
    onRegenerate?: () => void;
    /** Rewind to a user message (optionally restoring files) and load it into the composer card for editing. */
    onEditMessage?: (userIndex: number, value: string, restoreFiles?: boolean) => void;
    onForkMessage?: (messageId: string) => void;
    forkLabel?: string;
    /** Restore workspace files to a turn's shadow checkpoint. */
    onRestoreCheckpoint?: (userIndex: number, sha: string) => void;
    editDisabledTitle?: string;
    restoreDisabledTitle?: string;
    onReviewChanges?: (sha: string, path?: string, turnNumber?: number) => void;
    reviewSha?: string | null;
    reviewPanelOpen?: boolean;
    reviewFiles?: ReviewChange[];
    turnFiles?: Record<string, ReviewChange[]>;
    /** Open the native diff editor for a completed edit step. */
    onOpenDiff?: (edits: OpenDiffEdit[]) => void;
    /** Release the turn while a running terminal command keeps going. */
    onBackgroundTerminal?: (callId: string) => void;
    /** Stop a background job the user is watching. */
    onKillBackground?: (jobId: string) => void;
    /** A run is in flight - footer actions hide while true. */
    busy?: boolean;
    /** Connection status - drives corner-bracket color on bubbles. */
    conn?: ConnectionStatus;
    /** No credential configured - empty state becomes a setup prompt. */
    setupMode?: boolean;
    /** Opens the credentials page; the target preselects the matching
     *  provider (remote-provider chip vs local-runtime chip). */
    onOpenCredentials?: (target: 'byok' | 'local') => void;
    /** Interactive view for the current update_task_list step (see
     *  MessageItem). Undefined when the session has no task list. */
    taskList?: TaskListView;
    activeChildCalls?: ReadonlySet<string>;
    /** Index of the first message to MOUNT. Older messages stay in the array
     *  (indices below are absolute) and are revealed by `onShowEarlier` - the
     *  live transcript is complete, only the DOM window is bounded. */
    firstVisible?: number;
    onShowEarlier?: () => void;
    /** Transcript display prefs (Settings switches) - forwarded to every
     *  bubble so a settings change re-renders the pills already on screen. */
    transcriptPrefs?: TranscriptPrefs;
}

export interface HistoryIndexCache {
    sourceMessages: ChatMessage[] | null;
    historySlice: ChatMessage[];
    historyLen: number;
    start: number;
    lastHistoryCp: string | undefined;
    userIndexOf: Map<string, number>;
    checkpoints: Map<string, string | undefined>;
    checkpointNumbers: Map<string, number>;
    checkpointKeys: Map<number, string>;
    lastHistoryAssistantId: string | undefined;
    lastCheckpoint: string | undefined;
    lastCheckpointNumber: number;
    visibleHistory: Array<{ message: ChatMessage; absIndex: number }>;
}

export function canReuseHistoryCache(
    cached: HistoryIndexCache | null,
    messages: readonly ChatMessage[],
    historyLen: number,
    start: number,
    isTrailingStreaming: boolean,
): cached is HistoryIndexCache {
    if (!cached || cached.start !== start || cached.historyLen !== historyLen) return false;
    if (!isTrailingStreaming && cached.sourceMessages === messages) return true;
    const lastHistoryCp = historyLen > 0 ? messages[historyLen - 1]?.cp : undefined;
    if (cached.lastHistoryCp !== lastHistoryCp) return false;
    if (cached.historySlice.length !== historyLen) return false;
    for (let i = 0; i < historyLen; i++) {
        if (cached.historySlice[i] !== messages[i]) return false;
    }
    return true;
}

export function buildHistoryIndex(
    messages: ChatMessage[],
    historyLen: number,
    start: number,
    sourceMessages: ChatMessage[] | null,
): HistoryIndexCache {
    let userCount = 0;
    const userIndexOf = new Map<string, number>();
    let checkpoint: string | undefined;
    const checkpoints = new Map<string, string | undefined>();
    let checkpointNumber = 0;
    const checkpointNumbers = new Map<string, number>();
    const checkpointKeys = new Map<number, string>();
    let prevReviewCp: string | undefined;
    let prevReviewTurn = 0;
    let lastHistoryAssistantId: string | undefined;
    const visibleHistory: Array<{ message: ChatMessage; absIndex: number }> = [];

    for (let idx = 0; idx < historyLen; idx++) {
        const m = messages[idx];
        if (m.role === 'user') {
            checkpoint = m.cp;
            if (m.cp) {
                checkpointNumber++;
                if (prevReviewCp !== undefined) {
                    checkpointKeys.set(prevReviewTurn, `${prevReviewCp}:${m.cp}`);
                }
                prevReviewCp = m.cp;
                prevReviewTurn = checkpointNumber;
            }
            userIndexOf.set(m.id, userCount++);
        } else if (m.role === 'assistant') {
            lastHistoryAssistantId = m.id;
        }
        checkpointNumbers.set(m.id, checkpointNumber);
        checkpoints.set(m.id, checkpoint);
        if (idx >= start && !m.hidden) {
            visibleHistory.push({ message: m, absIndex: idx });
        }
    }
    if (prevReviewCp !== undefined) {
        checkpointKeys.set(prevReviewTurn, `${prevReviewCp}:`);
    }

    return {
        sourceMessages,
        historySlice: messages.slice(0, historyLen),
        historyLen,
        start,
        lastHistoryCp: historyLen > 0 ? messages[historyLen - 1]?.cp : undefined,
        userIndexOf,
        checkpoints,
        checkpointNumbers,
        checkpointKeys,
        lastHistoryAssistantId,
        lastCheckpoint: checkpoint,
        lastCheckpointNumber: checkpointNumber,
        visibleHistory,
    };
}

export const MessageList = forwardRef<HTMLDivElement, MessageListProps>(function MessageList(
    { messages, onScroll, className, ariaLabel, contentRef, onApprovalDecision, onDecisionResponse, onSecretRequestAnswer, onRegenerate, onEditMessage, onForkMessage, forkLabel, onRestoreCheckpoint, editDisabledTitle, restoreDisabledTitle, onReviewChanges, reviewSha, reviewFiles, turnFiles, onOpenDiff, onBackgroundTerminal, onKillBackground, busy, conn, setupMode, onOpenCredentials, taskList, activeChildCalls, firstVisible = 0, onShowEarlier, transcriptPrefs, tabIndex, emptyState, messageDetails, messageFooters, messageDelegations, managedWork, endContent, renderAssistantMarkdown, directionOfText },
    ref
) {
    // Clamp so an out-of-range window still mounts the newest bubble (never a
    // blank list) and never starts past the end.
    const start = messages.length === 0 ? 0 : Math.max(0, Math.min(firstVisible, messages.length - 1));
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
    const isTrailingStreaming = lastMessage?.role === 'assistant' && lastMessage.status === 'streaming';
    const historyLen = isTrailingStreaming ? messages.length - 1 : messages.length;

    // Memoize historical user-index map, checkpoint metadata, and non-streaming
    // visible items separately from the trailing live streaming message so
    // streaming deltas hit cache in O(n) pointer checks while any replaced
    // middle row always invalidates cleanly.
    const historyCacheRef = useRef<HistoryIndexCache | null>(null);
    const cached = historyCacheRef.current;
    const canReuseCache = canReuseHistoryCache(cached, messages, historyLen, start, isTrailingStreaming);

    const history = canReuseCache
        ? cached
        : (historyCacheRef.current = buildHistoryIndex(
            messages,
            historyLen,
            start,
            isTrailingStreaming ? null : messages,
        ));

    const { userIndexOf, checkpoints, checkpointNumbers, checkpointKeys, visibleHistory } = history;
    const lastAssistantId = isTrailingStreaming && lastMessage
        ? lastMessage.id
        : history.lastHistoryAssistantId;

    // Track message IDs already present on initial load / thread switch so
    // history never replays animations, while any newly arriving assistant
    // message (streaming OR direct done) fades in smoothly line-by-line.
    const firstId = messages[0]?.id ?? '';
    const threadKeyRef = useRef<string>(firstId);
    const initialIdsRef = useRef<Set<string> | null>(null);
    if (initialIdsRef.current === null) {
        initialIdsRef.current = new Set(messages.map((m) => m.id));
    }
    if (firstId !== threadKeyRef.current) {
        const switchedBetweenThreads = threadKeyRef.current !== '' && firstId !== '';
        threadKeyRef.current = firstId;
        if (switchedBetweenThreads) {
            initialIdsRef.current = new Set(messages.map((m) => m.id));
        }
    }
    useEffect(() => {
        if (messages.length === 0) {
            threadKeyRef.current = '';
            initialIdsRef.current = new Set();
        }
    }, [messages.length]);

    // Bubble direction follows the app locale. Computed here (not inside the
    // memoized MessageItem) so a language flip re-renders existing bubbles
    // through the item's comparator.
    const dir = getLocale() === 'fa' ? 'rtl' : 'ltr';
    const initialIds = initialIdsRef.current;
    const renderItem = (
        m: ChatMessage,
        absIndex: number,
        msgCheckpoint: string | undefined,
        msgCheckpointNumber: number,
        msgUserIndex: number | undefined,
    ) => (
        <MessageItem
            key={m.id}
            message={m}
            leading={messageDetails?.get(m.id)}
            trailing={messageFooters?.get(m.id)}
            delegation={messageDelegations?.get(m.id)}
            managedWork={managedWork?.get(m.id)}
            renderAssistantMarkdown={renderAssistantMarkdown}
            textDirection={directionOfText?.(m.text)}
            onApprovalDecision={onApprovalDecision}
            onDecisionResponse={onDecisionResponse}
            onSecretRequestAnswer={onSecretRequestAnswer}
            onRegenerate={onRegenerate}
            onEditMessage={onEditMessage}
            onForkMessage={onForkMessage}
            forkLabel={forkLabel}
            onRestoreCheckpoint={onRestoreCheckpoint}
            editDisabledTitle={editDisabledTitle}
            restoreDisabledTitle={restoreDisabledTitle}
            onReviewChanges={onReviewChanges}
            reviewSha={msgCheckpoint}
            reviewTurnNumber={msgCheckpointNumber}
            reviewFiles={turnFiles?.[checkpointKeys.get(msgCheckpointNumber) ?? ''] ?? (msgCheckpoint === reviewSha ? reviewFiles : undefined)}
            onOpenDiff={onOpenDiff}
            onBackgroundTerminal={onBackgroundTerminal}
            onKillBackground={onKillBackground}
            userIndex={msgUserIndex}
            isLastAssistant={m.id === lastAssistantId}
            busy={busy}
            conn={absIndex === messages.length - 1 ? conn : undefined}
            taskList={taskList && taskList.stepId && m.steps.some((s) => s.id === taskList.stepId) ? taskList : undefined}
            activeChildCalls={activeChildCalls?.size && m.steps.some(s => s.callId && activeChildCalls.has(s.callId)) ? activeChildCalls : undefined}
            dir={dir}
            transcriptPrefs={transcriptPrefs}
            animateReveal={m.role === 'assistant' && !initialIds.has(m.id)}
        />
    );

    return (
        <div
            className={className ? `messages ${className}` : 'messages'}
            ref={ref}
            onScroll={onScroll}
            role="log"
            tabIndex={tabIndex}
            /* role="log" implies aria-live="polite"; the whole log would then
               re-announce on every streamed chunk. Live announcements are
               scoped to the streaming message instead (MessageItem). */
            aria-live="off"
            aria-label={ariaLabel ?? t('historyAria')}
        >
            <div className="messages-inner" ref={contentRef}>
            {messages.length === 0 && emptyState}
            {emptyState === undefined && messages.length === 0 && setupMode && (
                <div className="empty-state setup-empty">
                    <div className="empty-mark" aria-hidden="true">
                        <Unlink size={26} />
                    </div>
                    <h2>{t('credSetupTitle')}</h2>
                    <p>{t('credSetupDesc')}</p>
                    <div className="chip-row">
                        <button type="button" className="chip" onClick={() => onOpenCredentials?.('byok')}>
                            <Link size={14} />
                            <span>{t('credSetupAction')}</span>
                        </button>
                        <button type="button" className="chip" onClick={() => onOpenCredentials?.('local')}>
                            <Laptop size={14} />
                            <span>{t('credLocalBannerAction')}</span>
                        </button>
                    </div>
                </div>
            )}
            {start > 0 && (
                <button
                    type="button"
                    className="show-earlier"
                    onClick={onShowEarlier}
                    aria-label={t('historyShowEarlierAria')}
                    title={t('historyShowEarlierAria')}
                >
                    <ChevronUp size={13} aria-hidden="true" />
                    <span>{t('historyShowEarlier')}</span>
                </button>
            )}
            {/* Keep the live row in the same keyed list when it becomes history.
                Separate sibling lists remount the bubble and replay every line. */}
            {[...visibleHistory, ...(isTrailingStreaming && lastMessage && !lastMessage.hidden && messages.length - 1 >= start
                ? [{ message: lastMessage, absIndex: messages.length - 1 }] : [])].map(({ message, absIndex }) =>
                renderItem(
                    message,
                    absIndex,
                    isTrailingStreaming && message === lastMessage ? history.lastCheckpoint : checkpoints.get(message.id),
                    isTrailingStreaming && message === lastMessage ? history.lastCheckpointNumber : checkpointNumbers.get(message.id) ?? 0,
                    userIndexOf.get(message.id),
                )
            )}
            {endContent}
            </div>
        </div>
    );
});
