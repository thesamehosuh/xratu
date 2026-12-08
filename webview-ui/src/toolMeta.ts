/**
 * Tool icon + label lookup, shared by the transcript pills and the approval
 * card. Extracted from `MessageItem.tsx` so both surfaces resolve a tool name
 * through ONE table - the card used to import the pair back out of the
 * transcript component, which made the extraction circular.
 */
import {
    Bot,
    BookOpen,
    Check,
    CodeXml,
    Copy,
    Cpu,
    Download,
    FilePen,
    FileText,
    FolderOpen,
    FolderTree,
    GitBranch,
    GitPullRequest,
    Globe,
    HelpCircle,
    ListChecks,
    Lock,
    Package,
    PackagePlus,
    Search,
    ShieldCheck,
    SquareTerminal,
    Trash2,
    Wrench,
} from 'lucide-react';
import { t, tf } from './i18n';
import { normalizeToolName, toolFamily } from './transcriptPrefs';

export const TOOL_ICONS: Array<{ re: RegExp; icon: typeof Wrench }> = [
    { re: /^(start_download|control_download|list_downloads|download_file|wait_for_download)$/, icon: Download },
    { re: /^view_image$/, icon: FileText },
    { re: /^symbols$/, icon: CodeXml },
    { re: /^execute$/, icon: CodeXml },
    { re: /^verify_file$/, icon: ShieldCheck },
    { re: /^(inspect_archive|extract_archive)$/, icon: Package },
    { re: /^(link|unlink|watch|unwatch|get)_pull_request$|^list_(?:thread_)?pull_requests$/, icon: GitPullRequest },
    { re: /^proxy_/, icon: Globe },
    { re: /^(opencode_web(?:search|fetch)|WebSearch|WebFetch|websearch|webfetch)$/, icon: Globe },
    { re: /^opencode_/, icon: Bot },
    { re: /^browser_/, icon: Globe },
    { re: /^(update_task_list|TodoWrite|todowrite)$/, icon: ListChecks },
    { re: /^(ask_user_question|ask_session_question)$/, icon: HelpCircle },
    { re: /^(?:.+__)?request_secret$/, icon: Lock },
    { re: /^(spawn_agent|send_agent|inspect_agents|wait_agents|stop_agent|list_agent_targets)$/, icon: Bot },
    { re: /^(task|Task|Agent|subagent)$/, icon: Bot },
    { re: /^exit_plan_mode$/, icon: ShieldCheck },
    { re: /^(skill|Skill)$/, icon: BookOpen },
    { re: /^(Bash|bash|shell)$|terminal|command/, icon: SquareTerminal },
    // Before the generic fallbacks: `process` shares no substring with any
    // other family, so without its own row it rendered as a bare wrench.
    { re: /^process_input$/, icon: SquareTerminal },
    { re: /^process$/, icon: Cpu },
    { re: /^Grep$|^grep$|grep/, icon: Search },
    { re: /^Glob$|^glob$|glob/, icon: Search },
    { re: /read_files|file_info/, icon: FileText },
    { re: /^Read$|^read$|read_file/, icon: FileText },
    { re: /^LS$|^list$|list_files|dir/, icon: FolderOpen },
    { re: /directory_tree/, icon: FolderTree },
    { re: /^(Edit|MultiEdit|edit)$|edit|replace|patch/, icon: FilePen },
    // Whole-file writers carry no "edit/replace/patch" substring, so they used
    // to fall through to the generic Wrench - the one edit-family tool that did
    // not read as a file edit.
    { re: /^(Write|write|write_file|create_file)$/, icon: FilePen },
    { re: /copy_file/, icon: Copy },
    { re: /move_file/, icon: FilePen },
    { re: /delete_file/, icon: Trash2 },
    { re: /definition/, icon: CodeXml },
    { re: /find_/, icon: Search },
    { re: /workspace_symbols/, icon: CodeXml },
    { re: /diagnostics/, icon: Check },
    { re: /git_/, icon: GitBranch },
    { re: /fetch_url/, icon: Globe },
    { re: /web_search/, icon: Globe },
    { re: /test/, icon: ShieldCheck },
    { re: /dependency/, icon: Package },
    { re: /install_/, icon: PackagePlus },
    { re: /mcp__/, icon: FolderOpen },
];

/** Persian labels for the builtin tool pills - shown RTL like the thinking
 *  pill; unknown/external tools fall back to their raw LTR name. */
const TOOL_LABELS: Array<{ re: RegExp; key: Parameters<typeof t>[0] }> = [
    { re: /^spawn_agent$/, key: 'childLaunch' },
    { re: /^send_agent$/, key: 'childSendInstruction' },
    { re: /^inspect_agents$/, key: 'childInspect' },
    { re: /^wait_agents$/, key: 'childWait' },
    { re: /^stop_agent$/, key: 'agentStop' },
    { re: /^(start_download|download_file)$/, key: 'toolStartDownload' },
    { re: /^wait_for_download$/, key: 'toolWaitDownload' },
    { re: /^view_image$/, key: 'toolViewImage' },
    { re: /^symbols$/, key: 'toolDefinitions' },
    { re: /^verify_file$/, key: 'toolVerifyFile' },
    { re: /^(inspect_archive|extract_archive)$/, key: 'toolInspectArchive' },
    { re: /^control_download$/, key: 'toolControlDownload' },
    { re: /^list_downloads$/, key: 'toolListDownloads' },
    { re: /^link_pull_request$/, key: 'prLink' },
    { re: /^unlink_pull_request$/, key: 'prUnlink' },
    { re: /^watch_pull_request$/, key: 'prWatch' },
    { re: /^unwatch_pull_request$/, key: 'prUnwatch' },
    { re: /^get_pull_request$|^list_(?:thread_)?pull_requests$/, key: 'prTitle' },
    { re: /^(opencode_websearch|WebSearch|websearch)$/, key: 'toolNativeWebSearch' },
    { re: /^(opencode_webfetch|WebFetch|webfetch)$/, key: 'toolNativeWebFetch' },
    { re: /^opencode_/, key: 'toolOpenCode' },
    { re: /^browser_open$/, key: 'toolBrowserOpen' },
    { re: /^browser_(?:evaluate|snapshot)$/, key: 'toolBrowserInspect' },
    { re: /^browser_status$/, key: 'toolBrowserStatus' },
    { re: /^browser_screenshot$/, key: 'toolBrowserScreenshot' },
    { re: /^browser_click$/, key: 'toolBrowserClick' },
    { re: /^browser_fill$/, key: 'toolBrowserFill' },
    { re: /^browser_press$/, key: 'toolBrowserPress' },
    { re: /^browser_wait_for$/, key: 'toolBrowserWait' },
    { re: /^browser_scroll$/, key: 'toolBrowserScroll' },
    { re: /^browser_resize$/, key: 'toolBrowserResize' },
    { re: /^browser_close$/, key: 'toolBrowserClose' },
    { re: /^proxy_status$/, key: 'toolProxyStatus' },
    { re: /^(?:.+__)?request_secret$/, key: 'toolRequestSecret' },
    { re: /^proxy_list_nodes$/, key: 'toolProxyNodes' },
    { re: /^proxy_test$/, key: 'toolProxyTest' },
    { re: /^proxy_set_(?:thread|subsystem)_route$/, key: 'toolProxySetRoute' },
    { re: /^proxy_find_working_node$/, key: 'toolProxyFindNode' },
    { re: /^browser_/, key: 'toolBrowser' },
    { re: /^(run_terminal_command|Bash|bash|shell)$/, key: 'toolTerminal' },
    { re: /^execute$/, key: 'toolExecuteCode' },
    { re: /^process_input$/, key: 'toolTerminal' },
    { re: /^process$/, key: 'toolProcess' },
    { re: /^(ask_user_question|ask_session_question)$/, key: 'toolAskUserQuestion' },
    { re: /^(task|Task|Agent|subagent)$/, key: 'toolTask' },
    { re: /^list_agent_targets$/, key: 'txAgentTargets' },
    { re: /^(read_file|Read|read)$/, key: 'toolReadFile' },
    { re: /^read_files$/, key: 'toolReadFiles' },
    { re: /^file_info$/, key: 'toolFileInfo' },
    { re: /^(list_files|LS|list)$/, key: 'toolListFiles' },
    { re: /^(grep_search|Grep|grep)$/, key: 'toolGrepSearch' },
    { re: /^(glob_search|Glob|glob)$/, key: 'toolGlobSearch' },
    { re: /^replace_in_file$/, key: 'toolReplaceInFile' },
    { re: /^apply_patch$/, key: 'toolApplyPatch' },
    { re: /^(edit_file|Edit|MultiEdit|edit)$/, key: 'toolEditFile' },
    { re: /^(write_file|create_file|Write|write)$/, key: 'toolWriteFile' },
    { re: /^copy_file$/, key: 'toolCopyFile' },
    { re: /definition$/, key: 'toolDefinitions' },
    { re: /^git_status$/, key: 'toolGitStatus' },
    { re: /^git_diff$/, key: 'toolGitDiff' },
    { re: /^git_log$/, key: 'toolGitLog' },
    { re: /^git_commit$/, key: 'toolGitCommit' },
    { re: /^git_show$/, key: 'toolGitShow' },
    { re: /^git_blame$/, key: 'toolGitBlame' },
    { re: /^git_branch$/, key: 'toolGitBranch' },
    { re: /^git_show_stash$/, key: 'toolGitStash' },
    { re: /^git_checkout$/, key: 'toolGitCheckout' },
    { re: /^git_pull$/, key: 'toolGitPull' },
    { re: /^git_push$/, key: 'toolGitPush' },
    { re: /^git_merge$/, key: 'toolGitMerge' },
    { re: /^fetch_url$/, key: 'toolFetchUrl' },
    { re: /^find_definitions$/, key: 'toolFindDefinitions' },
    { re: /^find_references$/, key: 'toolFindReferences' },
    { re: /^workspace_symbols$/, key: 'toolWorkspaceSymbols' },
    { re: /^get_diagnostics$/, key: 'toolGetDiagnostics' },
    { re: /^directory_tree$/, key: 'toolDirectoryTree' },
    { re: /^run_tests$/, key: 'toolRunTests' },
    { re: /^move_file$/, key: 'toolMoveFile' },
    { re: /^delete_file$/, key: 'toolDeleteFile' },
    { re: /^check_dependencies$/, key: 'toolCheckDependencies' },
    { re: /^install_dependency$/, key: 'toolInstallDependency' },
    { re: /^web_search$/, key: 'toolWebSearch' },
    { re: /^update_task_list$/, key: 'toolUpdateTaskList' },
    { re: /^exit_plan_mode$/, key: 'toolExitPlanMode' },
    { re: /^skill$/, key: 'toolSkill' },
];

export function toolIcon(tool?: string): typeof Wrench {
    tool = normalizeToolName(tool);
    if (!tool) return Wrench;
    for (const { re, icon } of TOOL_ICONS) {
        if (re.test(tool)) return icon;
    }
    return Wrench;
}

export function toolLabel(tool?: string): { fa: string; known: boolean } {
    tool = normalizeToolName(tool);
    if (!tool) return { fa: t('toolGeneric'), known: false };
    for (const { re, key } of TOOL_LABELS) {
        if (re.test(tool)) return { fa: t(key), known: true };
    }
    // External MCP tools: strip the mcp__<server>__ namespace into a
    // "server · tool" display (still LTR content inside the RTL pill).
    if (tool.startsWith('mcp__')) {
        const rest = tool.slice(5);
        const sep = rest.indexOf('__');
        if (sep > 0) return { fa: `${rest.slice(0, sep)} · ${rest.slice(sep + 2).replace(/[_-]+/g, ' ')}`, known: false };
    }
    return { fa: tool.replace(/[_-]+/g, ' '), known: false };
}

const actionCounts = {
    read: ['txOneRead', 'txReadCount'],
    search: ['txOneSearch', 'txSearchCount'],
    edit: ['txOneEdit', 'txEditCount'],
    terminal: ['txOneCommand', 'txCommandCount'],
} as const;

export function summarizeToolActions(calls: readonly { tool?: string }[]): string[] {
    const counts = new Map<string, { count: number; label: string; priority: number; numberLabel?: (count: number) => string }>();
    for (const call of calls) {
        const tool = normalizeToolName(call.tool);
        const family = toolFamily(tool);
        const labels = family in actionCounts ? actionCounts[family as keyof typeof actionCounts] : undefined;
        const key = labels || family === 'subagent' ? family : `tool:${tool}`;
        const priority = family === 'subagent' || family === 'edit' ? 2 : labels || family === 'git' ? 1 : 0;
        const entry = counts.get(key);
        if (entry) {
            entry.count++;
        } else if (labels) {
            counts.set(key, { count: 1, priority, label: t(labels[0]), numberLabel: count => tf(labels[1], { count: String(count) }) });
        } else if (family === 'subagent') {
            counts.set(key, { count: 1, priority, label: t('txAgentAction'), numberLabel: count => tf('txAgentActions', { count: String(count) }) });
        } else {
            counts.set(key, { count: 1, priority, label: toolLabel(tool).fa });
        }
    }
    const actions = [...counts.values()];
    const overflow = actions.length > 4 ? actions.sort((a, b) => b.priority - a.priority || b.count - a.count).splice(3) : [];
    const summary = actions.map(({ count, label, numberLabel }) => count === 1 ? label
        : numberLabel ? numberLabel(count) : `${label} ×${count}`);
    const hiddenCount = overflow.reduce((sum, action) => sum + action.count, 0);
    if (hiddenCount > 0) summary.push(hiddenCount === 1 ? t('txAndOneOtherAction') : tf('txAndOtherActions', { count: String(hiddenCount) }));
    return summary;
}

export function toolActivityTarget(args: Record<string, unknown> | null, tool?: string): string | undefined {
    const family = toolFamily(tool);
    const pathKeys = ['path', 'file_path', 'filePath'];
    const keys = family === 'terminal' ? ['command', 'description']
        : family === 'subagent' ? ['description', 'subagent_type', 'agent']
        : family === 'git' ? [...pathKeys, 'message', 'branch', 'revision', 'ref', 'remote', 'name', 'stash']
        : [...pathKeys, 'pattern', 'query', 'url', 'description', 'name', 'action'];
    for (const key of keys) {
        const value = args?.[key];
        if (typeof value === 'string' && value.trim()) return value.trim().replace(/\s+/g, ' ');
    }
}
