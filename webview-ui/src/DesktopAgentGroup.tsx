import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useId, useState, type MouseEvent } from 'react';
import type { Locale } from '../../desktop/shared/contracts';
import type { DesktopChildSessionView } from '../../desktop/shared/orchestration-contracts';
import { strings } from '../../desktop/shared/strings';
import { MotionDisclosure } from './components/motion/primitives';
import {
    SubagentAvatar,
    SubagentAvatarCircles,
    subagentEngineLabel,
    type SubagentAvatarTone,
} from './components/SubagentAvatarCircles';
import { toolArgs } from './components/ToolDetails';
import { formatDuration } from './datetime';
import { t } from './i18n';
import { toolActivityTarget, toolLabel } from './toolMeta';

const stateKeys = {
    idle: 'childIdle',
    queued: 'agentQueued',
    running: 'agentRunning',
    stopping: 'childStopping',
    waiting_for_workspace: 'childWaitingWorkspace',
    waiting_for_approval: 'agentWaiting',
    waiting_for_answer: 'agentWaitingQuestion',
    completed: 'agentDone',
    failed: 'agentFailed',
    interrupted: 'agentInterrupted',
} as const;

type AgentState = DesktopChildSessionView['state'];
type AgentTone = SubagentAvatarTone;

export function agentTone(state: AgentState): AgentTone {
    switch (state) {
        case 'queued': case 'running': case 'stopping': return state;
        case 'waiting_for_workspace': case 'waiting_for_approval': case 'waiting_for_answer': return 'waiting';
        case 'completed': return 'complete';
        case 'cancelled': case 'interrupted': return 'stopped';
        case 'failed': return 'failed';
        case 'idle': return 'ready';
    }
}

export function isAgentActive(child: DesktopChildSessionView): boolean {
    const tone = agentTone(child.state);
    return child.queued > 0 || tone === 'running' || tone === 'queued' || tone === 'stopping' || tone === 'waiting';
}

function displayState(child: DesktopChildSessionView): AgentState {
    return child.queued > 0 && ['idle', 'completed', 'failed', 'cancelled', 'interrupted'].includes(child.state)
        ? 'queued' : child.state;
}

const countKeys = {
    running: 'subsessionsRunning',
    queued: 'subsessionsQueued',
    stopping: 'subsessionsStopping',
    waiting: 'subsessionsWaiting',
    complete: 'subsessionsFinished',
    stopped: 'subsessionsStopped',
    failed: 'subsessionsFailed',
} as const;

export function agentGroupStatus(sessions: readonly DesktopChildSessionView[], language: Locale): string {
    const counts = new Map<AgentTone, number>();
    for (const session of sessions) {
        const tone = agentTone(displayState(session));
        counts.set(tone, (counts.get(tone) ?? 0) + 1);
    }
    const number = new Intl.NumberFormat(language);
    return Object.entries(countKeys).flatMap(([tone, key]) => {
        const count = counts.get(tone as AgentTone);
        return count ? [strings[language][key].replace('{count}', number.format(count))] : [];
    }).join(' · ');
}

export function AgentStateLabel({ child, language }: { child: DesktopChildSessionView; language: Locale }) {
    const state = displayState(child);
    return <span className="desktop-agent-state" data-tone={agentTone(state)}>
        <span className="desktop-agent-dot" aria-hidden="true" />
        {state === 'cancelled' ? strings[language].subsessionsStoppedState : t(stateKeys[state])}
    </span>;
}

function AgentElapsed({ startedAt, endedAt, live }: { startedAt: number; endedAt?: number; live: boolean }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!live || endedAt !== undefined) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [live, endedAt, startedAt]);
    const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));
    return <span className="desktop-agent-time" title={formatDuration(seconds, 'long')}>{formatDuration(seconds)}</span>;
}

export function AgentRow({ child, language, onOpen }: {
    child: DesktopChildSessionView;
    language: Locale;
    onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
    const tool = child.activeTool;
    const active = isAgentActive(child);
    const tone = agentTone(displayState(child));
    const target = tool?.arguments && toolActivityTarget(toolArgs(tool.arguments), tool.name);
    const progress = tool?.name ? [toolLabel(tool.name).fa, target].filter(Boolean).join(' · ') : child.liveText;
    const detail = active
        ? progress || (displayState(child) === 'queued' ? strings[language].subsessionsPreparing : child.title !== child.profile ? child.profile : '')
        : child.error || (child.state === 'completed' ? child.latestReport : undefined) || child.profile;
    const summary = detail.replace(/\s+/g, ' ').trim();
    const preview = summary.length > 200 ? `${summary.slice(0, 199)}…` : summary;
    const state = <AgentStateLabel child={child} language={language} />;
    const engineName = subagentEngineLabel(child.engineId);
    const avatarTip = `${child.title || child.profile} · ${engineName}`;
    return <button type="button" className="desktop-agent-row" data-agent-id={child.id} onClick={onOpen}>
        <SubagentAvatar engineId={child.engineId} tone={tone} size="md" title={avatarTip} />
        {language === 'fa' && state}
        <span className="desktop-agent-row-copy">
            <strong dir="auto" title={child.title || child.profile}>{child.title || child.profile}</strong>
            {preview && <span dir="auto" title={preview}>{preview}</span>}
        </span>
        {language === 'en' && state}
        {child.startedAt !== undefined && (active || child.endedAt !== undefined) &&
            <AgentElapsed startedAt={child.startedAt} endedAt={child.endedAt} live={active} />}
        <ChevronRight size={13} className="desktop-agent-chevron" aria-hidden="true" />
    </button>;
}

export function DesktopAgentGroup({ groupId, sessions, language, expansion, onOpen }: {
    groupId: string;
    sessions: readonly DesktopChildSessionView[];
    language: Locale;
    expansion: Map<string, boolean>;
    onOpen: (id: string, trigger: HTMLButtonElement) => void;
}) {
    const active = sessions.some(isAgentActive);
    const [open, setOpen] = useState(() => expansion.get(groupId) ?? active);
    useEffect(() => {
        if (active && !expansion.has(groupId)) {
            expansion.set(groupId, true);
            setOpen(true);
        }
    }, [active, expansion, groupId]);
    const id = useId();
    const count = sessions.length === 1 ? strings[language].subsessionsGroupOne
        : strings[language].subsessionsGroupMany.replace('{count}', new Intl.NumberFormat(language).format(sessions.length));
    const avatarItems = sessions.map((child) => ({
        id: child.id,
        engineId: child.engineId,
        model: child.model,
        title: child.title || child.profile,
        tone: agentTone(displayState(child)),
    }));
    return <section className="desktop-agent-group" data-live={active}>
        <button type="button" className="desktop-agent-group-toggle" data-agent-group={groupId}
            aria-expanded={open} aria-controls={id} onClick={() => { expansion.set(groupId, !open); setOpen(!open); }}>
            <SubagentAvatarCircles
                items={avatarItems}
                maxVisible={3}
                size="md"
                language={language}
                showSingleStatus
            />
            <strong>{count}</strong>
            <span className="desktop-agent-group-summary" aria-live="polite">{agentGroupStatus(sessions, language)}</span>
            <ChevronDown size={13} className="desktop-agent-group-chevron" aria-hidden="true" />
        </button>
        <MotionDisclosure open={open} id={id}>
            {sessions.map(child => <AgentRow key={child.id} child={child} language={language}
                onOpen={event => onOpen(child.id, event.currentTarget)} />)}
        </MotionDisclosure>
    </section>;
}
