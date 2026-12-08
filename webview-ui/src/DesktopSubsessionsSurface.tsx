import { ArrowLeft, ArrowUp, ArrowUpRight, Bot, Brain, Check, GitBranch, Plus, Square } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { AgentProfileView, DesktopChildSessionView, SubagentIsolation } from '../../desktop/shared/orchestration-contracts';
import { strings } from '../../desktop/shared/strings';
import { AgentRow, AgentStateLabel, agentTone, isAgentActive } from './DesktopAgentGroup';
import { composerDraftKey, readComposerDraft, saveComposerDraft } from './composerDrafts';
import { Dropdown } from './components/Dropdown';
import { InputBar } from './components/InputBar';
import { MessageList } from './components/MessageList';
import { SubagentAvatar, SubagentAvatarCircles, subagentEngineLabel } from './components/SubagentAvatarCircles';
import { renderDesktopMarkdown } from './desktopMarkdown';
import { t } from './i18n';
import { markdownProseDirection } from './textDirection';
import { TranscriptClipboard } from './transcriptClipboard';
import { TranscriptLinks } from './transcriptLinks';
import type { TranscriptPrefs } from './transcriptPrefs';
import type { ChatMessage, Step } from './transcriptTypes';

export interface AgentSelectionRequest {
    id: string;
}

const SUBSESSION_TRANSCRIPT_PREFS: TranscriptPrefs = {
    expand: {},
    options: { detail: 'balanced', commands: 'collapsed', reasoning: 'collapsed', compactCompleted: true },
};

const copyToClipboard = (text: string) => window.workspace.copyToClipboard(text);

export function DesktopSubsessionsSurface({
    projectId, sessionId, sessions, language, request, selectedByThread, scrollPositions,
    workspacePath, sendShortcut, onOpenFile, onSessionsChange, onParent,
}: {
    projectId: string;
    sessionId?: string;
    sessions: readonly DesktopChildSessionView[];
    language: Locale;
    request?: AgentSelectionRequest;
    selectedByThread: Map<string, string>;
    scrollPositions: Map<string, number>;
    workspacePath: string;
    sendShortcut: 'enter' | 'mod-enter';
    onOpenFile: (path: string) => void;
    onSessionsChange: (next: DesktopChildSessionView[]) => void;
    onParent: () => void;
}) {
    const labels = strings[language];
    const rootKey = composerDraftKey(projectId, sessionId ?? null);
    const [selectedId, setSelectedId] = useState(() => selectedByThread.get(rootKey));
    const [profiles, setProfiles] = useState<AgentProfileView[]>([]);
    const [launching, setLaunching] = useState(false);
    const [newProfile, setNewProfile] = useState('explore');
    const [newIsolation, setNewIsolation] = useState<SubagentIsolation>('shared');
    const [newPrompt, setNewPrompt] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ childId?: string; message: string }>();
    const heading = useRef<HTMLHeadingElement>(null);
    const overview = useRef<HTMLHeadingElement>(null);
    const focusOverview = useRef(false);
    const launcher = useRef<HTMLTextAreaElement>(null);
    const appliedRequest = useRef<AgentSelectionRequest>();
    const match = request && sessions.find(child => child.id === request.id || child.parentCallId === request.id);
    const requestedId = request !== appliedRequest.current ? match?.id : undefined;
    const selected = sessions.find(child => child.id === (requestedId ?? selectedId));
    const openChild = (id: string) => {
        selectedByThread.set(rootKey, id);
        setSelectedId(id);
        setLaunching(false);
    };
    useLayoutEffect(() => {
        if (!requestedId) return;
        appliedRequest.current = request;
        selectedByThread.set(rootKey, requestedId);
        setSelectedId(requestedId);
        setLaunching(false);
        heading.current?.focus({ preventScroll: true });
    }, [request, requestedId, rootKey, selectedByThread]);
    useLayoutEffect(() => {
        if (selected) heading.current?.focus({ preventScroll: true });
        else if (focusOverview.current) {
            overview.current?.focus({ preventScroll: true });
            focusOverview.current = false;
        }
    }, [selected?.id]); // A live update never takes focus away from the child composer.

    useEffect(() => {
        if (!launching) return;
        let current = true;
        void window.workspace.listAgentProfiles(projectId).then(reply => {
            if (!current) return;
            if (reply.status === 'agentProfiles') {
                const valid = reply.profiles.filter(profile => !profile.error);
                setProfiles(valid);
                setNewProfile(name => valid.some(profile => profile.name === name) ? name : valid[0]?.name ?? '');
            } else if (reply.status === 'error') setError({ message: reply.detail ?? labels[reply.code] });
        }).catch(() => { if (current) setError({ message: labels.serviceUnavailable }); });
        launcher.current?.focus();
        return () => { current = false; };
    }, [launching, projectId, labels]);

    const handleLaunch = async () => {
        if (!sessionId || !newPrompt.trim() || !newProfile || busy) return;
        setBusy(true);
        setError(undefined);
        try {
            const reply = await window.workspace.createChildSession({
                projectId, sessionId, profile: newProfile, prompt: newPrompt.trim(), isolation: newIsolation,
            });
            if (reply.status === 'childSessions') {
                onSessionsChange(reply.sessions);
                if (reply.createdChildId) openChild(reply.createdChildId);
                setNewPrompt('');
                setLaunching(false);
            } else if (reply.status === 'error') setError({ message: reply.detail ?? labels[reply.code] });
        } catch {
            setError({ message: labels.serviceUnavailable });
        } finally {
            setBusy(false);
        }
    };

    const returnToAgents = () => {
        selectedByThread.delete(rootKey);
        focusOverview.current = true;
        setSelectedId(undefined);
        setError(undefined);
    };

    return <section className="desktop-subsessions-surface" aria-label={labels.surfaceAgents}>
        <header className="desktop-subsessions-bar">
            {selected ? (
                <button type="button" className="ghost-btn small" onClick={returnToAgents}>
                    <ArrowLeft size={14} className="desktop-agent-back-arrow" aria-hidden="true" /><span>{labels.surfaceAgents}</span>
                </button>
            ) : (
                <h2 ref={overview} tabIndex={-1}>
                    {sessions.length > 0 ? (
                        <SubagentAvatarCircles
                            items={sessions.map((child) => ({
                                id: child.id,
                                engineId: child.engineId,
                                title: child.title || child.profile,
                                tone: agentTone(child.state),
                            }))}
                            maxVisible={3}
                            size="sm"
                            language={language}
                            showSingleStatus
                        />
                    ) : (
                        <Bot size={14} aria-hidden="true" />
                    )}
                    <span>{labels.surfaceAgents}</span>
                </h2>
            )}
            <div className="desktop-subsessions-bar-actions">
                {!selected && sessionId && !launching && (
                    <button type="button" className="ghost-btn small" onClick={() => { setError(undefined); setLaunching(true); }}>
                        <Plus size={14} aria-hidden="true" /><span>{labels.subsessionsNew}</span>
                    </button>
                )}
                <button type="button" className="ghost-btn small" onClick={onParent}>
                    <span>{labels.subsessionsParent}</span>
                </button>
            </div>
        </header>
        {selected && sessionId ? (
            <ChildConversation key={selected.id} child={selected} language={language} heading={heading}
                projectId={projectId} sessionId={sessionId} scrollPositions={scrollPositions}
                workspacePath={workspacePath} sendShortcut={sendShortcut} onOpenFile={onOpenFile} onSessionsChange={onSessionsChange} />
        ) : (
            <div className="desktop-subsessions-overview">
                {error && <p className="desktop-eco-err desktop-subsessions-err" role="alert">{error.message}</p>}
                {launching && <form className="desktop-subsessions-launcher" onSubmit={event => { event.preventDefault(); void handleLaunch(); }}>
                    <textarea ref={launcher} rows={4} dir="auto" className="desktop-eco-code-area" value={newPrompt}
                        aria-label={labels.subsessionsPromptPlaceholder} placeholder={labels.subsessionsPromptPlaceholder}
                        onChange={event => setNewPrompt(event.target.value)} />
                    <div className="desktop-eco-grid">
                        <div className="desktop-field">
                            <span>{labels.subsessionsProfile}</span>
                            <Dropdown id="subsession-profile" label={labels.subsessionsProfile} value={newProfile}
                                options={profiles.map(profile => ({ value: profile.name, label: profile.name }))} onChange={setNewProfile} />
                        </div>
                        <div className="desktop-field">
                            <span>{labels.agentsIsolationLabel}</span>
                            <Dropdown id="subsession-isolation" label={labels.agentsIsolationLabel} value={newIsolation}
                                options={[
                                    { value: 'shared', label: labels.agentsIsolationShared },
                                    { value: 'worktree', label: labels.agentsIsolationWorktree },
                                ]}
                                onChange={value => setNewIsolation(value as SubagentIsolation)} />
                        </div>
                    </div>
                    <div className="desktop-eco-actions">
                        <button type="button" className="settings-ghost-action" disabled={busy} onClick={() => setLaunching(false)}>{labels.cancel}</button>
                        <button type="submit" className="settings-primary-action"
                            disabled={busy || !newPrompt.trim() || !profiles.some(profile => profile.name === newProfile)}>
                            {labels.subsessionsLaunch}
                        </button>
                    </div>
                </form>}
                {sessions.length ? <div className="desktop-subsessions-list">
                    {[...sessions].reverse().map(child => <AgentRow key={child.id} child={child} language={language} onOpen={() => openChild(child.id)} />)}
                </div> : !launching && <p className="desktop-subsessions-empty">
                    {sessionId ? labels.subsessionsEmpty : labels.subsessionsStartThreadFirst}
                </p>}
            </div>
        )}
    </section>;
}

function ChildConversation({
    child, language, heading, projectId, sessionId, scrollPositions, workspacePath, sendShortcut, onOpenFile, onSessionsChange,
}: {
    child: DesktopChildSessionView;
    language: Locale;
    heading: React.Ref<HTMLHeadingElement>;
    projectId: string;
    sessionId: string;
    scrollPositions: Map<string, number>;
    workspacePath: string;
    sendShortcut: 'enter' | 'mod-enter';
    onOpenFile: (path: string) => void;
    onSessionsChange: (next: DesktopChildSessionView[]) => void;
}) {
    const labels = strings[language];
    const copyLabel = t('copyCode');
    const draftKey = composerDraftKey(composerDraftKey(projectId, sessionId), child.id);
    const [draft, setDraft] = useState(() => readComposerDraft(draftKey).text);
    const receipt = useRef<{ id: string; text: string }>();
    const log = useRef<HTMLDivElement>(null);
    const [taskAbove, setTaskAbove] = useState(false);
    const follow = useRef(!scrollPositions.has(draftKey));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const live = isAgentActive(child);

    const { chatMessages, messageDetails } = useMemo(() => {
        const results = new Map(
            child.messages
                .filter((message) => message.role === 'tool' && message.toolCallId)
                .map((message) => [message.toolCallId!, message]),
        );
        const declared = new Set(child.messages.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? []));
        const timeline: ChatMessage[] = [];
        const details = new Map<string, ReactNode>();

        const baseTs = child.startedAt || 0;
        for (const message of child.messages) {
            if (message.role === 'user') {
                timeline.push({
                    id: message.id,
                    role: 'user',
                    text: message.content,
                    status: 'done',
                    steps: [],
                    createdAt: baseTs,
                });
                if (message.source === 'parent') {
                    details.set(message.id, <span className="desktop-subsession-sender">{labels.subsessionsFromParent}</span>);
                }
                continue;
            }
            if (message.role === 'tool') {
                if (message.toolCallId && declared.has(message.toolCallId)) continue;
                const orphanStep: Step = {
                    id: message.id,
                    kind: 'toolCall',
                    text: '',
                    result: message.content,
                    isError: message.isError,
                };
                const last = timeline[timeline.length - 1];
                if (last && last.role === 'assistant') {
                    last.steps.push(orphanStep);
                } else {
                    timeline.push({
                        id: message.id,
                        role: 'assistant',
                        text: '',
                        status: 'done',
                        steps: [orphanStep],
                        createdAt: baseTs,
                    });
                }
                continue;
            }
            const steps: Step[] = (message.toolCalls ?? []).map((call) => {
                const result = results.get(call.id);
                return {
                    id: call.id,
                    kind: 'toolCall',
                    tool: call.name,
                    text: call.arguments,
                    live: call.live,
                    result: result?.content,
                    isError: result?.isError,
                };
            });
            timeline.push({
                id: message.id,
                role: 'assistant',
                text: message.content,
                status: 'done',
                steps,
                createdAt: baseTs,
            });
        }

        if (live || child.activeTool || child.liveText) {
            const liveSteps: Step[] = child.activeTool
                ? [{
                    id: `${child.generation}:${child.activeTool.name}:${child.activeTool.arguments ?? ''}`,
                    kind: 'toolCall',
                    tool: child.activeTool.name,
                    text: child.activeTool.arguments ?? '',
                    live: child.activeTool.live,
                }]
                : [];
            timeline.push({
                id: `${child.id}:live:${child.generation}`,
                role: 'assistant',
                text: child.liveText ?? '',
                status: live ? 'streaming' : 'done',
                steps: liveSteps,
                createdAt: child.endedAt ?? baseTs,
            });
        }

        return { chatMessages: timeline, messageDetails: details };
    }, [child.activeTool, child.endedAt, child.generation, child.id, child.liveText, child.messages, child.startedAt, labels.subsessionsFromParent, live]);

    const updateTaskVisibility = useCallback(() => {
        const area = log.current;
        const task = area?.querySelector<HTMLElement>('.msg.user');
        setTaskAbove(!!area && !!task && task.getBoundingClientRect().top < area.getBoundingClientRect().top - 1);
    }, []);
    const links = useMemo(() => ({
        projectPath: child.worktreePath ?? workspacePath,
        // File surfaces resolve paths in the parent checkout.
        onOpenFile: child.worktreePath ? undefined : onOpenFile,
        onOpenExternal: (url: string) => { void window.workspace.openExternalUrl(url); },
    }), [child.worktreePath, onOpenFile, workspacePath]);
    const renderMarkdown = useCallback((text: string) => renderDesktopMarkdown(text, copyLabel), [copyLabel]);
    const directionOfText = useCallback((text: string) => markdownProseDirection(text) ?? 'auto', []);

    useLayoutEffect(() => {
        const area = log.current;
        if (area) area.scrollTop = follow.current ? area.scrollHeight : scrollPositions.get(draftKey) ?? 0;
        updateTaskVisibility();
    }, [child.revision, child.displayRevision, draftKey, scrollPositions, updateTaskVisibility]);

    const changeDraft = (update: SetStateAction<string>) => {
        const text = typeof update === 'function' ? update(readComposerDraft(draftKey).text) : update;
        saveComposerDraft(draftKey, text, []);
        setDraft(text);
    };

    const act = async (action: 'send' | 'stop' | 'report') => {
        if (busy) return;
        const text = draft.trim();
        if (action === 'send' && !text) return;
        if (action === 'send' && receipt.current?.text !== text) receipt.current = { id: crypto.randomUUID(), text };
        setBusy(true);
        setError(undefined);
        try {
            const reply = action === 'send'
                ? await window.workspace.sendChildSession(projectId, sessionId, child.id, text, receipt.current!.id)
                : action === 'stop'
                    ? await window.workspace.stopChildSession(projectId, sessionId, child.id)
                    : await window.workspace.reportChildSession(projectId, sessionId, child.id);
            if (reply.status === 'childSessions') {
                onSessionsChange(reply.sessions);
                if (action === 'send') {
                    receipt.current = undefined;
                    if (readComposerDraft(draftKey).text.trim() === text) {
                        saveComposerDraft(draftKey, '', []);
                        setDraft(current => current.trim() === text ? '' : current);
                    }
                }
            } else if (reply.status === 'error') setError(reply.detail ?? labels[reply.code]);
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    return <div className="conversation-panel desktop-conversation desktop-subsession-detail is-subsession">
        <h2 className="sr-only" ref={heading} tabIndex={-1} dir="auto">{child.title || child.profile}</h2>

        <div className="chat-stage desktop-transcript-area">
            <TranscriptClipboard.Provider value={copyToClipboard}>
                <TranscriptLinks.Provider value={links}>
                    <MessageList
                        ref={log}
                        className="desktop-subsession-log"
                        ariaLabel={labels.subsessionsConversation}
                        messages={chatMessages}
                        messageDetails={messageDetails}
                        busy={live}
                        transcriptPrefs={SUBSESSION_TRANSCRIPT_PREFS}
                        renderAssistantMarkdown={renderMarkdown}
                        directionOfText={directionOfText}
                        onScroll={() => {
                            const area = log.current;
                            if (!area) return;
                            follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 48;
                            if (follow.current) scrollPositions.delete(draftKey);
                            else scrollPositions.set(draftKey, area.scrollTop);
                            updateTaskVisibility();
                        }}
                        endContent={(
                            <>
                                {child.limited && <p className="desktop-subsession-note">{t('agentTraceLimited')}</p>}
                                {(child.error || child.errorKey) && <p className="desktop-eco-err" role="alert" dir="auto">{child.error ?? t('childStorageFailed')}</p>}
                            </>
                        )}
                    />
                </TranscriptLinks.Provider>
            </TranscriptClipboard.Provider>
            {taskAbove && <button
                type="button"
                className="jump-btn desktop-jump desktop-subsession-jump"
                onMouseDown={(event) => { event.preventDefault(); }}
                onClick={() => {
                    const area = log.current;
                    const task = area?.querySelector<HTMLElement>('.msg.user');
                    if (area && task) {
                        const padTop = Number.parseFloat(getComputedStyle(area).paddingTop) || 0;
                        area.scrollTop = Math.max(0, area.scrollTop + task.getBoundingClientRect().top - area.getBoundingClientRect().top - padTop);
                    }
                }}
            ><ArrowUp size={13} aria-hidden="true" /><span>{labels.subsessionsJumpTask}</span></button>}
        </div>

        <footer className="compose-dock desktop-composer-area desktop-subsession-footer">
            <div className="desktop-subsession-meta">
                <div className="desktop-subsession-status" role="status">
                    <AgentStateLabel child={child} language={language} />
                    {child.queued > 0 && <span>{t('childInstructionQueued')}</span>}
                </div>
                <span className="desktop-subsession-engine-meta" title={`${subagentEngineLabel(child.engineId)}${child.model ? ` · ${child.model}` : ''}`}>
                    <SubagentAvatar engineId={child.engineId} size="xs" />
                    {child.model ? <code dir="ltr">{child.model}</code> : <span>{subagentEngineLabel(child.engineId)}</span>}
                </span>
                {child.effort && <span title={`${t('thinkingLevel')} · ${child.effort}`}>
                    <Brain size={12} aria-hidden="true" /><bdi>{child.effort}</bdi>
                </span>}
                {child.worktreeBranch && <span dir="ltr" title={child.worktreeBranch}>
                    <GitBranch size={12} aria-hidden="true" /><code>{child.worktreeBranch}</code>
                </span>}
                {live && <button type="button" className="ghost-btn small desktop-subsession-action" disabled={busy || child.state === 'stopping'}
                    onClick={() => void act('stop')}>
                    <Square size={12} aria-hidden="true" /><span>{t('agentStop')}</span>
                </button>}
                {!live && child.reportState === 'pending' && <button type="button" className="ghost-btn small desktop-subsession-action" disabled={busy}
                    onClick={() => void act('report')}>
                    <ArrowUpRight size={13} aria-hidden="true" /><span>{labels.subsessionsReportToParent}</span>
                </button>}
                {!live && child.reportState === 'delivered' && <span className="desktop-subsession-reported desktop-subsession-action">
                    <Check size={13} aria-hidden="true" />{labels.subsessionsReported}
                </span>}
            </div>
            {error && <p className="desktop-eco-err" role="alert" dir="auto">{error}</p>}
            {!child.readOnly && <div className="desktop-composer">
                <InputBar
                    draftKey={draftKey}
                    draftText={{ value: draft, onChange: changeDraft }}
                    placeholderOverride={labels.subsessionsSendPlaceholder}
                    sendLabelOverride={labels.subsessionsSend}
                    autoFocus={false}
                    busy={false}
                    sendDisabled={busy}
                    sendShortcut={sendShortcut}
                    showSummary={false}
                    allowAttachments={false}
                    activeEngine={child.engineId ?? 'xratu'}
                    selectedModel={child.model ?? subagentEngineLabel(child.engineId)}
                    thinkingLevel={child.effort ?? null}
                    modelPickerDisabled
                    onCancel={() => void act('stop')}
                    onSend={() => { void act('send'); return false; }}
                />
            </div>}
        </footer>
    </div>;
}
