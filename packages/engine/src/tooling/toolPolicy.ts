/**
 * Desktop tool availability, approval policies across the 4 execution modes,
 * and irreversible command guards.
 */

export type ExecutionMode = 'ask' | 'auto-edit' | 'auto' | 'plan' | 'full';

export type ToolEffect = 'read' | 'write' | 'execute' | 'session';

export const TOOL_POLICY: Record<string, { effect: ToolEffect; plan: boolean }> = {
    update_task_list: { effect: 'session', plan: true },
    ask_user_question: { effect: 'session', plan: true },
    request_secret: { effect: 'session', plan: true },
    exit_plan_mode: { effect: 'session', plan: true },
    read_file: { effect: 'read', plan: true },
    view_image: { effect: 'read', plan: true },
    list_files: { effect: 'read', plan: true },
    glob_search: { effect: 'read', plan: true },
    grep_search: { effect: 'read', plan: true },
    web_search: { effect: 'read', plan: true },
    fetch_url: { effect: 'read', plan: true },
    skill: { effect: 'read', plan: true },
    edit_file: { effect: 'write', plan: false },
    apply_patch: { effect: 'write', plan: false },
    write_file: { effect: 'write', plan: false },
    run_terminal_command: { effect: 'execute', plan: false },
    process_input: { effect: 'execute', plan: false },
    process: { effect: 'session', plan: false },
    proxy_status: { effect: 'read', plan: true },
    proxy_list_nodes: { effect: 'read', plan: true },
    proxy_test: { effect: 'read', plan: true },
    proxy_set_thread_route: { effect: 'session', plan: false },
    proxy_find_working_node: { effect: 'session', plan: false },
    proxy_set_subsystem_route: { effect: 'execute', plan: false },
    download_file: { effect: 'execute', plan: false },
    wait_for_download: { effect: 'session', plan: false },
    browser_status: { effect: 'read', plan: true },
    browser_snapshot: { effect: 'read', plan: true },
    browser_screenshot: { effect: 'read', plan: true },
    browser_wait_for: { effect: 'read', plan: true },
    browser_open: { effect: 'execute', plan: false },
    browser_click: { effect: 'execute', plan: false },
    browser_fill: { effect: 'execute', plan: false },
    browser_press: { effect: 'execute', plan: false },
    browser_scroll: { effect: 'execute', plan: false },
    browser_resize: { effect: 'execute', plan: false },
    browser_evaluate: { effect: 'execute', plan: false },
    browser_close: { effect: 'execute', plan: false },
    list_pull_requests: { effect: 'read', plan: true },
    link_pull_request: { effect: 'session', plan: false },
    task: { effect: 'session', plan: true },
    spawn_agent: { effect: 'session', plan: true },
    send_agent: { effect: 'session', plan: true },
    inspect_agents: { effect: 'read', plan: true },
    list_agent_targets: { effect: 'read', plan: true },
    wait_agents: { effect: 'read', plan: true },
    stop_agent: { effect: 'session', plan: true },
};

export function isAvailableTool(name: string, mode: ExecutionMode): boolean {
    if (!Object.hasOwn(TOOL_POLICY, name)) return false;
    const policy = TOOL_POLICY[name];
    if (!policy) return false;
    if (name === 'exit_plan_mode') return mode === 'plan';
    if (mode === 'plan') return policy.plan;
    return true;
}

/** Whether the tool requires user approval under the selected execution mode.
 *  Note: catastrophic terminal commands are ALWAYS hard-refused regardless of mode. */
export function toolRequiresApprovalForMode(name: string, mode: ExecutionMode): boolean {
    if (!Object.hasOwn(TOOL_POLICY, name)) return true;
    const policy = TOOL_POLICY[name];
    if (!policy) return true;
    if (mode === 'plan') return false;
    if (mode === 'full') return false;
    if (mode === 'auto-edit' || mode === 'auto') return policy.effect === 'execute';
    return policy.effect === 'write' || policy.effect === 'execute';
}

/** Hard-denied irreversible system-destruction patterns (POSIX + Windows cmd.exe).
 *  Ported from ~/Projects/xratu/src/mcp.ts. */
const CATASTROPHIC_COMMAND_RE = new RegExp([
    String.raw`\bmkfs(\.\w+)?\b`,
    String.raw`\bdd\b[^|]*\bof=\/dev\/(?:sd|nvme|hd|r?disk\d)`,
    String.raw`:\(\)\s*\{.*\};\s*:\|\s*:`,
    String.raw`\brm\b[^|;&>]*\s\/(\*|\s|$|--)`,
    String.raw`\bshred\b[^|;&]*\/dev\/`,
    String.raw`\bfind\b[^|;&]*\s\/\s+[^|;&]*-delete\b`,
    String.raw`>\s*\/dev\/(sd[a-z]|nvme\d+|r?disk\d)`,
    String.raw`\bformat(\.com)?\s+[a-z]:`,
    String.raw`\bdiskpart\b`,
    String.raw`\bcipher\b[^|]*\/w`,
    String.raw`\b(rd|rmdir)\b[^&|>]*\/s\b[^&|]*\b[a-z]:\\?\s*$`,
    String.raw`\bdel\b[^&|>]*\/[fs].*\/[fsq][^&|>]*\b[a-z]:\\`,
    String.raw`\bwmic\b[^|]*\bdelete\b`,
].join('|'), 'i');

export function isCatastrophicCommand(command: string): boolean {
    return CATASTROPHIC_COMMAND_RE.test(command.trim());
}
