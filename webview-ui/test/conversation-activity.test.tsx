import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { strict as assert } from 'node:assert';
import { ActivityTimeline, MessageItem, TASK_LIST_TOOL } from '../src/components/MessageItem';
import { conversationPrefs, transcriptOptions } from '../src/transcriptPrefs';
import { setLocale } from '../src/i18n';
import { renderDesktopMarkdown } from '../src/desktopMarkdown';
import type { ChatMessage, Step } from '../src/types';

setLocale('en');
const call = (id: string, tool: string, extra: Partial<Step> = {}): Step => ({ id, kind: 'toolCall', tool, text: JSON.stringify({ path: `${id}.ts`, command: id, pattern: id }), result: `${id} result`, ...extra });
const text = (id: string): Step => ({ id, kind: 'text', text: id, html: `<p>${id}</p>` });
const thought: Step = { id: 'thought', kind: 'thinking', text: 'private-reasoning-marker' };
const steps = [call('read-a', 'read_file'), thought, call('search', 'grep_search'), call('read-b', 'read_file'), text('progress-marker'), call('edit-a', 'apply_patch'), call('edit-b', 'replace_in_file'), call('npm test', 'run_terminal_command', { result: undefined })];
const message: ChatMessage = { id: 'turn', role: 'assistant', status: 'streaming', text: '', steps, createdAt: 0 };
const render = (extra = {}, value = message) => renderToString(createElement(MessageItem, { message: value, ...extra }));
const groups = (html: string) => (html.match(/class="step conversation-work-group/g) ?? []).length;
const original = JSON.stringify(message);

const balanced = render();
assert.equal(groups(balanced), 2, 'mixed exploration and edits each form one group');
assert.doesNotMatch(balanced, /Explored|Edited/);
assert.match(balanced, /2 reads/);
assert.match(balanced, /1 search/);
assert.doesNotMatch(balanced, /private-reasoning-marker/);
assert.doesNotMatch(balanced, /npm test/);
assert.equal(JSON.stringify(message), original, 'display projection leaves recorded steps untouched');

const expandedReasoning = render({ transcriptPrefs: { expand: {}, options: { reasoning: 'expanded' } } });
const expandedGroups = [...expandedReasoning.matchAll(/<details class="step conversation-work-group[^>]*>/g)].map(match => match[0]);
assert.equal(expandedGroups.length, 2);
assert.match(expandedGroups[0], /open=""/, 'thinking opens its containing exploration group');
assert.doesNotMatch(expandedGroups[1], /open=""/, 'thinking does not expand an unrelated edit group');
const editsExpanded = render({ transcriptPrefs: { expand: { edit: true } } });
assert.match(editsExpanded, /<details class="step conversation-work-group running" open="">/, 'edit preference still expands edit groups');

const activity = renderToString(createElement(ActivityTimeline, { messages: [message], transcriptPrefs: { expand: { thinking: true } } }));
assert.match(activity, /private-reasoning-marker/);
assert.match(activity, /progress-marker/);
assert.equal(groups(activity), 0, 'Activity keeps the complete recorded trace');
assert.doesNotMatch(balanced, /View in Activity/);
// Read pills have no auto-expand switch: their bodies mount only on a manual
// toggle, so the trace keeps their summaries (both reads still render).
assert.equal((activity.match(/Read file/g) ?? []).length, 2);

const detailed = render({ transcriptPrefs: { expand: { thinking: true }, options: { detail: 'detailed' } } });
assert.equal(groups(detailed), 0);
assert.match(detailed, /private-reasoning-marker/);
const minimal = render({ transcriptPrefs: { expand: {}, options: { detail: 'minimal' } } }, { ...message, steps: [text('old-progress'), ...steps] });
assert.doesNotMatch(minimal, /old-progress/);
assert.match(minimal, /progress-marker/);
assert.doesNotMatch(minimal, /npm test/);
assert.equal(groups(minimal), 2, 'prose remains a grouping boundary even when hidden');

const separated = render({}, { ...message, steps: [steps[0], text('boundary'), steps[2]] });
assert.equal(groups(separated), 2);
const tasks = (id: string, status: string, extra: Partial<Step> = {}) => call(id, TASK_LIST_TOOL, {
    text: JSON.stringify({ tasks: [{ label: 'Update checkout', status }] }), ...extra,
});
const taskSteps = [tasks('first-plan', 'pending'), call('between', 'read_file'), tasks('second-plan', 'completed'),
    tasks('rejected-plan', 'pending', { isError: true }), tasks('unconfirmed-plan', 'pending', { result: undefined })];
const updatedTasks = render({}, { ...message, steps: [...taskSteps, text('task-response')] });
assert.equal((updatedTasks.match(/class="task-list-inline"/g) ?? []).length, 1);
assert.match(updatedTasks.replaceAll('<!-- -->', ''), /1\/1/);
assert.ok(updatedTasks.indexOf('Update checkout') < updatedTasks.indexOf('1 read'));

const agentSteps = [call('child', 'spawn_agent', { callId: 'child-call' }), call('status', 'inspect_agents'),
    call('bg', 'run_terminal_command', { background: { jobId: 'job-1', byUser: false }, result: undefined }),
    call('during', 'run_terminal_command', { result: undefined })];
const childWork = render({ activeChildCalls: new Set(['child-call']) }, { ...message,
    steps: [agentSteps[0], text('While the child works'), ...agentSteps.slice(1)] });
assert.equal(groups(childWork), 2);
assert.match(childWork, /Sub-session running/);
assert.match(childWork, /Background process/);
assert.doesNotMatch(childWork, /Inspect child sessions|Run terminal command/);
const finishedYieldCmd = render({}, {
    ...message,
    status: 'done',
    steps: [
        call('r1', 'read_file'),
        call('y1', 'run_terminal_command', { background: { jobId: 'job-yield-done', byUser: false }, result: 'STDOUT:\nok\nExit code: 0' }),
        call('y2', 'run_terminal_command', { background: { jobId: 'job-yield-fail', byUser: false }, result: 'STDOUT:\nfail\nExit code: 1' }),
    ],
});
assert.equal((finishedYieldCmd.match(/class="completed-steps"/g) ?? []).length, 1, 'finished yield_ms commands stay collapsed inside the work summary');
assert.doesNotMatch(finishedYieldCmd, /class="step terminal|Background process/);
const compactWork = render({}, { ...message, status: 'done', steps: [...taskSteps, ...agentSteps,
    call('edit', 'apply_patch'), call('search', 'grep_search'), call('proxy', 'proxy_status'), call('fetch', 'fetch_url'), text('done')] });
assert.match(compactWork, /and \d+ other actions/);
assert.doesNotMatch(compactWork, /Run terminal command/);
assert.equal((compactWork.match(/class="task-list-inline"/g) ?? []).length, 1);
const failed = call('failed-command', 'run_terminal_command', { result: 'STDOUT:\nfailed\nExit code: 1' });
const commandSteps = [call('lint', 'run_terminal_command'), call('build', 'run_terminal_command')];
const commandMessage = { ...message, steps: [...commandSteps, text('command-response')] };
const commands = render({}, commandMessage);
assert.equal(groups(commands), 1, 'balanced groups consecutive successful commands');
assert.doesNotMatch(commands, /Commands ran/);
assert.match(commands, /class="conversation-work-summary" dir="auto" title="Ran 2 commands">Ran 2 commands<\/span>/);
assert.doesNotMatch(commands, /conversation-work-group" open=""/);
assert.match(render({ transcriptPrefs: { expand: {}, options: { commands: 'expanded' } } }, commandMessage), /conversation-work-group" open=""/, 'expanded commands opens the group');
assert.equal(groups(render({ transcriptPrefs: { expand: {}, options: { detail: 'detailed' } } }, commandMessage)), 0, 'detailed keeps individual commands');
assert.equal(groups(render({}, { ...message, steps: [...commandSteps, failed, call('after-failure', 'run_terminal_command')] })), 1, 'failures share command groups');
assert.equal(groups(render({}, { ...message, steps: [commandSteps[0], text('command-boundary'), commandSteps[1]] })), 2, 'prose splits command groups');
const bridged = render({}, { ...message, steps: [call('dl', 'xratu:download_file'), call('route', 'mcp__xratu__proxy_find_working_node'), text('bridge-response')] });
assert.match(bridged, /Start download/);
assert.doesNotMatch(bridged, /download_file|proxy_find_working_node/);
const managed = new Map([['dl', createElement('button', null, 'Artifact downloading')]]);
for (const status of ['streaming', 'done'] as const) {
    const html = render({ managedWork: managed }, {
        ...message, status, waitingForWork: true, steps: [call('dl', 'download_file'), ...commandSteps, text('managed-response')],
    });
    assert.match(html, /Ran 2 commands/);
    assert.match(html, /Artifact downloading/);
    assert.doesNotMatch(html, /Start download/);
    assert.equal(html.includes('Waiting for background work'), status === 'streaming');
}
const mixed = render({}, { ...message, steps: [commandSteps[0], call('status', 'git_status'), call('read', 'read_file'), call('edit', 'apply_patch'), text('mixed-response')] });
assert.equal(groups(mixed), 1, 'balanced folds adjacent work across tool families');
assert.doesNotMatch(mixed, />Activity<|>Working</);
for (const label of ['1 command', 'Git status', '1 read', '1 edit']) assert.ok(mixed.includes(label), label);
assert.doesNotMatch(mixed, /edit\.ts/);
assert.equal(groups(render({}, { ...message, steps: [call('status', 'git_status'), call('diff', 'git_diff')] })), 1, 'git calls group together');
const mixedEditsExpanded = render({ transcriptPrefs: { expand: { edit: true } } }, { ...message, steps: [commandSteps[0], call('edit', 'apply_patch'), text('mixed-response')] });
assert.match(mixedEditsExpanded, /conversation-work-group" open=""/, 'mixed groups honor contained edit expansion');
for (const liveSteps of [[], [thought], [steps.at(-1)!], commandSteps, [call('plan', TASK_LIST_TOOL, { result: undefined })], [text('streamed prose')]]) {
    const live = render({}, { ...message, steps: liveSteps });
    assert.equal((live.match(/class="working-row"/g) ?? []).length, 1, 'every active phase has one turn status');
}
assert.doesNotMatch(render({}, { ...message, status: 'done', steps: [...commandSteps, text('final')] }), /class="working-row"/, 'a finished turn never shows the status');
assert.doesNotMatch(render({}, { ...message, compacting: true, steps: commandSteps }), /class="working-row"/, 'compacting suppresses duplicate working status');
assert.doesNotMatch(render({}, { ...message, awaitingApproval: true }), /class="working-row"/, 'approval is a paused turn');
assert.doesNotMatch(render({}, { ...message, steps: [call('settled-cmd', 'run_terminal_command')], decisions: [{ decision_id: 'q1', question: 'Which one?', options: [] }] }), /class="working-row"/, 'a turn parked on an unanswered question is not a working turn');
const codeCall = render({}, { ...message, steps: [call('code', 'execute', { result: undefined })] });
assert.match(codeCall, />Run code<\/span>/);
assert.doesNotMatch(codeCall, /class="step-label"|>Activity</);
const markdownProps = { renderAssistantMarkdown: (value: string) => renderDesktopMarkdown(value, 'Copy') };
const buffered = { ...message, steps: [{ id: 'buffered', kind: 'text' as const, text: 'Whole paragraph.' }] };
assert.doesNotMatch(render(markdownProps, buffered), /assistant-prose|Whole paragraph|stream-paragraph-wait/);
assert.match(render(markdownProps, { ...buffered, status: 'done' }), /<div class="msg-content"[^>]*><p>Whole paragraph\.<\/p>/);
const commandActivity = renderToString(createElement(ActivityTimeline, { messages: [commandMessage], transcriptPrefs: { expand: { terminal: true } } }));
assert.equal(groups(commandActivity), 0);
assert.match(commandActivity, /lint result/);
assert.match(commandActivity, /build result/);
const exceptional = render({ transcriptPrefs: { expand: {}, options: { detail: 'minimal' } } }, { ...message, steps: [steps[0], failed, call('background', 'run_terminal_command', { background: { jobId: 'job', byUser: true } }), call('child', 'task'), call('interrupted', 'read_file', { interrupted: true })] });
assert.equal(groups(exceptional), 2, 'background processes are visible between work groups');
assert.doesNotMatch(exceptional, /class="step fail"/, 'closed groups omit individual failed calls');
assert.doesNotMatch(exceptional, /1 failed/);

const allFamilies = ['read_file', 'web_search', 'fetch_url', 'mcp__docs__lookup', 'get_diagnostics', 'process', 'start_download', 'inspect_archive', 'custom_tool'];
const mixedFamilies = render({}, { ...message, steps: [...allFamilies.map((tool, i) => call(`family-${i}`, tool)), text('family-response')] });
assert.equal(groups(mixedFamilies), 1, 'web, MCP, process, download and unknown calls share adjacent work grouping');
assert.match(mixedFamilies, /1 read/);
assert.match(mixedFamilies, /Web search/);
assert.match(mixedFamilies, /and 6 other actions/);
assert.doesNotMatch(mixedFamilies, /family-0 result/, 'a closed group stays thin');
for (const [family, tool] of [['web', 'web_search'], ['mcp', 'mcp__docs__lookup'], ['ops', 'get_diagnostics'], ['read', 'read_file'], ['search', 'grep_search'], ['git', 'git_status'], ['generic', 'custom_tool']]) {
    const familyMessage = { ...message, steps: [call(`preference-${family}`, tool)] };
    const expanded = render({ transcriptPrefs: { expand: { [family]: true } } }, familyMessage);
    assert.match(expanded, /<details class="step conversation-work-group" open="">/, `${family} preference opens its containing group`);
    assert.match(expanded, new RegExp(`preference-${family} result`), `${family} output remains reachable through its preference`);
    const collapsed = render({ transcriptPrefs: { expand: { [family]: false } } }, familyMessage);
    assert.doesNotMatch(collapsed, /conversation-work-group" open=""/, `${family} explicit collapse is honored`);
    const thin = render({ transcriptPrefs: { expand: { [family]: true } } }, { ...familyMessage, status: 'done' });
    assert.match(thin, /class="completed-steps"/);
    assert.doesNotMatch(thin, /class="completed-steps"[^>]*open=/, 'family expansion leaves the intentionally thin completed turn closed');
}
assert.equal(groups(render({ transcriptPrefs: { expand: {}, options: { detail: 'detailed' } } }, { ...message, steps: allFamilies.map((tool, i) => call(`detail-${i}`, tool)) })), 0);
const leadingThinking = render({ transcriptPrefs: { expand: {}, options: { reasoning: 'expanded' } } }, { ...message, steps: [thought, call('first', 'web_search')] });
assert.equal(groups(leadingThinking), 1);
assert.match(leadingThinking, /private-reasoning-marker/, 'leading thinking belongs to the adjacent work group');
const orphan: Step = { id: 'orphan', kind: 'toolResult', tool: 'mcp__docs__lookup', text: 'Error: retained orphan output', isError: true };
const orphanTrace = renderToString(createElement(ActivityTimeline, { messages: [{ ...message, steps: [orphan] }], transcriptPrefs: { expand: { mcp: true } } }));
assert.match(orphanTrace, /retained orphan output/, 'standalone restored results retain their output');
assert.match(orphanTrace, /class="step fail"/);
assert.doesNotMatch(render({}, { ...message, steps: [orphan] }), /1 failed|retained orphan output/);
const closedFailures = render({ transcriptPrefs: { expand: {}, options: { commands: 'collapsed' } } }, { ...message, steps: [failed] });
assert.doesNotMatch(closedFailures, /1 failed|failed-command/);
assert.match(closedFailures, /Thinking/);
const nativeShell = call('native-shell', 'shell', { text: '{"command":"git status --short"}' });
const shellTrace = { ...message, steps: [nativeShell, failed, text('shell-response')] };
assert.doesNotMatch(render({}, shellTrace), /git status --short/);
assert.match(render({}, shellTrace), /1 command/);
assert.doesNotMatch(render({}, shellTrace), /failed-command|2 commands/);
const expandedTrace = render({ transcriptPrefs: { expand: {}, options: { commands: 'expanded' } } }, shellTrace);
assert.match(expandedTrace, /git status --short/);
assert.match(expandedTrace, /failed-command/);
assert.match(expandedTrace, /class="step fail"/);
const compactTrace = render({}, { ...shellTrace, status: 'done', steps: [...shellTrace.steps, text('final-answer')] });
assert.doesNotMatch(compactTrace, /git status --short|failed-command|1 failed|2 commands/);
assert.doesNotMatch(closedFailures, /conversation-work-group" open=""/, 'explicit command collapse keeps errors summarized');

const completed = { ...message, status: 'done' as const, steps: [...steps, text('final-answer')] };
assert.match(render({}, completed), /class="completed-steps"/);
assert.doesNotMatch(render({}, completed), /progress-marker/);
assert.doesNotMatch(render({ transcriptPrefs: { expand: {}, options: { compactCompleted: false } } }, completed), /class="completed-steps"/);
assert.match(render({ transcriptPrefs: { expand: {}, options: { compactCompleted: false } } }, completed), /progress-marker/);
const noTimes = renderToString(createElement(ActivityTimeline, { messages: [message], transcriptPrefs: { expand: {}, options: { timestamps: false } } }));
assert.doesNotMatch(noTimes, /class="activity-age"/);
const errors = renderToString(createElement(ActivityTimeline, { messages: [{ ...message, steps: [...steps, failed] }], filter: 'failures' }));
assert.match(errors, /failed-command/);
assert.doesNotMatch(errors, /read-a|private-reasoning-marker/);
const reasoning = renderToString(createElement(ActivityTimeline, { messages: [message], filter: 'thinking', search: 'PRIVATE-REASONING', transcriptPrefs: { expand: { thinking: true } } }));
assert.match(reasoning, /private-reasoning-marker/);
assert.doesNotMatch(reasoning, /read-a/);
const progressSearch = renderToString(createElement(ActivityTimeline, { messages: [completed], search: 'progress-marker' }));
assert.match(progressSearch, /progress-marker/, 'search keeps intermediate prose in Activity');
assert.doesNotMatch(progressSearch, /final-answer/);
const finalSearch = renderToString(createElement(ActivityTimeline, { messages: [completed], search: 'final-answer' }));
assert.match(finalSearch, /No activity matches/);

const compactedStep: Step = { id: 'compact-1', kind: 'compacted', text: '', startedAt: 1_700_000_000_000 };
const compactedLive = render({}, { ...message, steps: [compactedStep, text('after-compact')] });
assert.match(compactedLive, /class="compaction-divider"/, 'live turn renders inline compacted indicator');
assert.match(compactedLive, /Conversation history compacted/);
const compactedDone = render({}, { ...message, status: 'done', steps: [compactedStep, { ...compactedStep, id: 'compact-2' }, ...steps, text('final-answer')] });
assert.equal((compactedDone.match(/class="compaction-divider"/g) ?? []).length, 1, 'collapsed completed turn keeps one compacted indicator visible');
const compactedActivity = renderToString(createElement(ActivityTimeline, { messages: [{ ...message, status: 'done', steps: [compactedStep, text('final-answer')] }], search: 'compacted' }));
assert.match(compactedActivity, /class="compaction-divider"/, 'Activity timeline includes compacted events');

assert.equal(transcriptOptions().detail, 'balanced');
assert.equal(conversationPrefs().expand.edit, false);
assert.equal(conversationPrefs({ expand: { edit: true } }).expand.edit, true, 'explicit legacy expansion survives');
assert.equal(transcriptOptions({ expand: { thinking: true, terminal: false } }).reasoning, 'expanded');
assert.equal(transcriptOptions({ expand: { terminal: false } }).commands, 'collapsed');
assert.equal(transcriptOptions({ expand: {}, options: { detail: 'minimal' } }).progress, 'latest');
console.log('conversation activity: live grouping, boundaries, retained traces, errors, presets, filters and legacy preferences passed');
