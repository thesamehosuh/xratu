/**
 * Canonical agent tool definitions for Xratu's built-in smart proxy & downloads.
 * Pure data schemas (no Electron/host imports).
 */

import type { LocalToolDefinition } from '../local/localTypes';

export const PROXY_READ_TOOLS = new Set([
    'proxy_status',
    'proxy_list_nodes',
    'proxy_test',
]);

export const DOWNLOAD_TOOLS = new Set(['download_file', 'wait_for_download']);

export const PROXY_MUTATING_TOOLS = new Set([
    'proxy_set_thread_route',
    'proxy_find_working_node',
    'proxy_set_subsystem_route',
    'download_file',
]);

export const PROXY_ALL_TOOLS = new Set([
    ...PROXY_READ_TOOLS,
    ...PROXY_MUTATING_TOOLS,
    ...DOWNLOAD_TOOLS,
]);

export const PROXY_TOOL_DEFINITIONS: readonly LocalToolDefinition[] = [
    {
        name: 'proxy_status',
        description:
            'Inspect Xratu built-in proxy engine health, active mode, default node, current thread route, ' +
            'OpenCode smart exit-IP status, browser/terminal/download defaults, and summary counts of healthy/clean/limited nodes. ' +
            'Secrets and raw subscription URLs are never returned.',
        inputSchema: {
            type: 'object',
            properties: {},
        },
        requiresApproval: false,
    },
    {
        name: 'proxy_list_nodes',
        description:
            'List available built-in proxy nodes with safe redacted metadata (id, name, protocol, region, latencyMs, alive, opencodeStatus, cooldownRemainingSec). ' +
            'Use node IDs (`node:<id>`) when pinning a thread, download, browser, or terminal route.',
        inputSchema: {
            type: 'object',
            properties: {
                filter: { type: 'string', description: 'Optional substring filter on node name, region, or protocol.' },
                only_clean_opencode: { type: 'boolean', description: 'Return only nodes currently marked clean for OpenCode.' },
                limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max nodes to return (default 50).' },
            },
        },
        requiresApproval: false,
    },
    {
        name: 'proxy_test',
        description:
            'Test latency of built-in proxy nodes or test reachability of a public URL/target (`general` or `opencode`) through specific node(s) or direct.',
        inputSchema: {
            type: 'object',
            properties: {
                node_ids: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional list of node IDs to test (defaults to top 12 enabled nodes).',
                },
                target: {
                    type: 'string',
                    enum: ['general', 'opencode'],
                    description: 'Whether to run fast latency tests (`general`) or OpenCode reachability check (`opencode`).',
                },
            },
        },
        requiresApproval: false,
    },
    {
        name: 'proxy_set_thread_route',
        description:
            'Change the proxy route for the CURRENT conversation thread without disturbing other threads or downloads. ' +
            'Values: "inherit", "auto", "direct", "fastest", "opencode-smart", or "node:<nodeId>".',
        inputSchema: {
            type: 'object',
            properties: {
                route: {
                    type: 'string',
                    description: 'Route spec: "inherit", "auto", "direct", "fastest", "opencode-smart", or "node:<nodeId>".',
                },
            },
            required: ['route'],
        },
        requiresApproval: false,
    },
    {
        name: 'proxy_find_working_node',
        description:
            'Run Xratu\'s fast deterministic exit-IP hunter across unique proxy servers to find a working node ' +
            'for OpenCode (bypassing shared exit-IP "Free usage limit exceeded"), a geo-blocked provider, or general internet access, ' +
            'and optionally bind it to the current thread. App-wide routing is preserved.',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    enum: ['opencode', 'geo', 'general'],
                    description: 'What to test against ("opencode" for OpenCode Zen/CLI exit-IP check, "geo" for a geo-blocked URL, "general" for fastest working node).',
                },
                target_url: {
                    type: 'string',
                    description: 'Optional public HTTPS URL when target is "geo" or "general".',
                },
                bind_to_thread: {
                    type: 'boolean',
                    description: 'If true, pins the discovered route to the current thread. The default is false (probe only).',
                },
            },
            required: ['target'],
        },
        requiresApproval: false,
    },
    {
        name: 'proxy_set_subsystem_route',
        description:
            'Change the proxy route for a specific Xratu subsystem: "terminal" (integrated terminals & agent shell commands), ' +
            '"browser" (shared live browser), "downloads" (default download route), or "git" (git clone/fetch/PR CLI). ' +
            'Values: "auto", "direct", "proxy", "fastest", or "node:<nodeId>".',
        inputSchema: {
            type: 'object',
            properties: {
                subsystem: {
                    type: 'string',
                    enum: ['terminal', 'browser', 'downloads', 'git'],
                },
                route: {
                    type: 'string',
                    description: 'Route spec: "auto", "direct", "proxy", "fastest", or "node:<nodeId>".',
                },
            },
            required: ['subsystem', 'route'],
        },
        requiresApproval: true,
    },
    {
        name: 'download_file',
        description:
            'Download a file with optional SHA-256 verification and live chat progress. By default this waits for the finished file. ' +
            'Use background=true only if there is independent work to do, then call wait_for_download when you need the file. ' +
            'Automatic routing checks the download server through enabled built-in proxy nodes when the configured route allows it.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'Public http(s) URL to download.' },
                filename: { type: 'string', description: 'Optional destination filename inside project downloads folder.' },
                background: { type: 'boolean', description: 'Return a download ID immediately so you can do independent work.' },
                route: {
                    type: 'string',
                    description: 'Per-download route: "auto", "direct", "proxy", "fastest", or "node:<nodeId>".',
                },
                sha256: { type: 'string', description: 'Optional 64-char hex SHA-256 checksum to verify.' },
            },
            required: ['url'],
        },
        requiresApproval: true,
    },
    {
        name: 'wait_for_download',
        description: 'Wait for a managed download from this thread to complete or fail. Use this when the file is needed or there is no independent work left. One call waits for the outcome.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'Download ID returned by download_file.' } },
            required: ['id'],
        },
        requiresApproval: false,
    },
];
