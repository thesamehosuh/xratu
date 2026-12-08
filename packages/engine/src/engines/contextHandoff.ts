/**
 * Portable cross-engine context handoff builder.
 *
 * Modeled after T3 Code Orchestrator v2 (`ContextHandoffService` and
 * `ContextHandoffDelivery`): when a user switches engines mid-thread (e.g.,
 * Xratu -> Claude Code CLI, Claude -> Codex, Codex -> Xratu), the target engine
 * starts a fresh native session and receives a compact, bounded textual handoff
 * covering prior user messages, assistant answers, commands/tools, and file edits.
 *
 * Pure Node/TypeScript (zero Electron or VS Code dependencies).
 */

import type { DesktopEngineId } from './cliEngines';

export interface HandoffStepLike {
    kind: 'thinking' | 'toolCall' | 'text' | 'compacted';
    tool?: string;
    text?: string;
    result?: string;
    isError?: boolean;
}

export interface HandoffEditLike {
    state: string;
    diff: { file: string; added: number; removed: number };
}

export interface HandoffMessageLike {
    role: 'user' | 'assistant';
    content: string;
    status?: string;
    engineId?: DesktopEngineId;
    steps?: HandoffStepLike[];
    edit?: HandoffEditLike;
    edits?: HandoffEditLike[];
}

export interface BuildCrossEngineHandoffInput {
    fromEngine: DesktopEngineId;
    toEngine: DesktopEngineId;
    threadTitle?: string | null;
    summary?: string | null;
    messages: readonly HandoffMessageLike[];
    maxChars?: number;
}

const DEFAULT_HANDOFF_BUDGET = 12_000;
const ITEM_EXCERPT_LIMIT = 480;
const TOOL_EXCERPT_LIMIT = 160;

const ENGINE_DISPLAY_NAMES: Record<DesktopEngineId, string> = {
    xratu: 'Xratu Native Engine',
    claude: 'Claude Code CLI',
    codex: 'Codex CLI',
    opencode: 'OpenCode CLI',
    antigravity: 'Antigravity (ACP)',
};

/** Collapse whitespace runs and cap length without splitting UTF-16 surrogate pairs. */
export function compactHandoffText(text: string, maxLength = ITEM_EXCERPT_LIMIT): string {
    const compacted = text.replace(/\s+/g, ' ').trim();
    if (compacted.length <= maxLength) return compacted;
    const end = Math.max(4, maxLength - 3);
    const last = compacted.charCodeAt(end - 1);
    const safeEnd = last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
    return `${compacted.slice(0, safeEnd)}...`;
}

function summarizeMessageForHandoff(message: HandoffMessageLike): string[] {
    const lines: string[] = [];
    if (message.role === 'user') {
        const text = compactHandoffText(message.content || '', ITEM_EXCERPT_LIMIT);
        if (text) lines.push(`- User: ${text}`);
        return lines;
    }

    const fromTag = message.engineId ? ` (${ENGINE_DISPLAY_NAMES[message.engineId]})` : '';
    const text = compactHandoffText(message.content || '', ITEM_EXCERPT_LIMIT);
    if (text) {
        lines.push(`- Assistant${fromTag}: ${text}`);
    }

    const edits = message.edits?.length ? message.edits : (message.edit ? [message.edit] : []);
    const appliedFiles = edits
        .filter((e) => e.state === 'applied' || e.state === 'approved')
        .map((e) => `${e.diff.file} (+${e.diff.added}/-${e.diff.removed})`);
    if (appliedFiles.length > 0) {
        lines.push(`- File changes: ${compactHandoffText(appliedFiles.join(', '), TOOL_EXCERPT_LIMIT)}`);
    }

    if (message.steps?.length) {
        const commands: string[] = [];
        for (const step of message.steps) {
            if (step.kind !== 'toolCall' || !step.tool) continue;
            if (step.tool === 'run_terminal_command' || step.tool === 'Bash' || step.tool === 'bash') {
                const detail = compactHandoffText(step.text || '', 100);
                commands.push(`${step.tool}${detail ? ` ${detail}` : ''}${step.isError ? ' [error]' : ''}`);
            }
        }
        if (commands.length > 0) {
            lines.push(`- Commands: ${compactHandoffText(commands.slice(-4).join('; '), TOOL_EXCERPT_LIMIT)}`);
        }
    }

    return lines;
}

/**
 * Build a portable textual handoff block summarizing prior conversation turns
 * when switching from one engine to another within the same thread.
 * Walks backward from the newest turns to keep the most recent context within budget.
 */
export function buildCrossEngineHandoff(input: BuildCrossEngineHandoffInput): string {
    const budget = Math.max(1_000, input.maxChars ?? DEFAULT_HANDOFF_BUDGET);
    const headerLines = [
        `[Context handoff from ${ENGINE_DISPLAY_NAMES[input.fromEngine]} to ${ENGINE_DISPLAY_NAMES[input.toEngine]}]`,
        'This thread previously ran on another engine. Continue seamlessly from the conversation history below without asking the user to repeat themselves.',
    ];
    if (input.threadTitle?.trim()) {
        headerLines.push(`Thread: ${compactHandoffText(input.threadTitle, 120)}`);
    }
    if (input.summary?.trim()) {
        headerLines.push(`Earlier summary: ${compactHandoffText(input.summary, 1_200)}`);
    }
    headerLines.push('Recent thread history:');

    const header = headerLines.join('\n');
    const selectedBlocks: string[] = [];
    let used = header.length + 2;
    let omittedCount = 0;

    for (let i = input.messages.length - 1; i >= 0; i--) {
        const msg = input.messages[i];
        if (msg.status === 'failed') continue;
        const lines = summarizeMessageForHandoff(msg);
        if (lines.length === 0) continue;
        const block = lines.join('\n');
        if (used + block.length + 1 > budget) {
            omittedCount = i + 1;
            break;
        }
        selectedBlocks.unshift(block);
        used += block.length + 1;
    }

    if (selectedBlocks.length === 0 && !input.summary?.trim()) {
        return '';
    }

    const parts = [header];
    if (omittedCount > 0) {
        parts.push(`- (${omittedCount} earlier message${omittedCount === 1 ? '' : 's'} omitted for context budget)`);
    }
    parts.push(...selectedBlocks);
    return parts.join('\n');
}

/** Combine an inline handoff block with the user's new prompt (matching T3 Code `withInlineContext`). */
export function withInlineHandoffContext(handoff: string, userPrompt: string): string {
    const trimmed = handoff.trim();
    if (!trimmed) return userPrompt;
    return `${trimmed}\n\nUser message:\n${userPrompt}`;
}
