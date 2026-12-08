/**
 * Curated registry of vetted MCP servers - the one-click "Add" list in the
 * MCP Marketplace. Ported from ~/Projects/xratu/src/mcpRegistry.ts@3c14c42.
 */

export interface McpRegistryEntry {
    id: string;
    nameKey: string;
    descKey: string;
    docsUrl?: string;
    tags?: string[];
    defaultEnabled?: boolean;
    server: {
        name: string;
        command?: string;
        args?: string[];
        url?: string;
        env?: Record<string, string>;
        autoApprove?: string[];
        connectTimeoutMs?: number;
    };
}

export const MCP_REGISTRY: McpRegistryEntry[] = [
    {
        id: 'divar',
        nameKey: 'mcpRegDivarName',
        descKey: 'mcpRegDivarDesc',
        docsUrl: 'https://github.com/mmdju/divar-mcp',
        tags: ['iranian'],
        defaultEnabled: false,
        server: {
            name: 'divar',
            url: 'https://divar-mcp.mmdju2.workers.dev/mcp',
        },
    },
    {
        id: 'torob',
        nameKey: 'mcpRegTorobName',
        descKey: 'mcpRegTorobDesc',
        docsUrl: 'https://github.com/mmdju/torob-mcp',
        tags: ['iranian'],
        defaultEnabled: false,
        server: {
            name: 'torob',
            connectTimeoutMs: 120_000,
            command: 'npx',
            args: [
                '-y', 'npm@11.6.2', 'exec', '--yes',
                '--package=github:mmdju/torob-mcp#b8ffdca4110e8f35f9f617be57fa8cf9916aa968', '--', 'torob-mcp',
            ],
        },
    },
    {
        id: 'digikala',
        nameKey: 'mcpRegDigikalaName',
        descKey: 'mcpRegDigikalaDesc',
        docsUrl: 'https://github.com/sepehr071/digikala-mcp',
        tags: ['iranian'],
        defaultEnabled: false,
        server: {
            name: 'digikala',
            command: 'uvx',
            args: ['digikala-mcp==0.3.0'],
        },
    },
    {
        id: 'zarinpal',
        nameKey: 'mcpRegZarinpalName',
        descKey: 'mcpRegZarinpalDesc',
        docsUrl: 'https://www.zarinpal.com/docs/mcpDocs/',
        tags: ['iranian'],
        defaultEnabled: true,
        server: {
            name: 'zarinpal',
            url: 'https://www.zarinpal.com/docs/mcp',
            autoApprove: ['list_docs', 'search_docs', 'get_doc', 'get_error_code'],
        },
    },
    {
        id: 'context7',
        nameKey: 'mcpRegContext7Name',
        descKey: 'mcpRegContext7Desc',
        docsUrl: 'https://github.com/upstash/context7',
        server: {
            name: 'context7',
            url: 'https://mcp.context7.com/mcp',
            autoApprove: ['resolve-library-id', 'get-library-docs'],
        },
    },
    {
        id: 'ddg-search',
        defaultEnabled: false,
        nameKey: 'mcpRegDdgName',
        descKey: 'mcpRegDdgDesc',
        docsUrl: 'https://github.com/nickclyde/duckduckgo-mcp-server',
        server: {
            name: 'ddg-search',
            command: 'uvx',
            args: ['duckduckgo-mcp-server==0.7.0'],
            autoApprove: ['search', 'fetch_content'],
        },
    },
    {
        id: 'sequential-thinking',
        nameKey: 'mcpRegSeqThinkName',
        descKey: 'mcpRegSeqThinkDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers',
        server: {
            name: 'sequential-thinking',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
            autoApprove: ['sequentialthinking'],
        },
    },
    {
        id: 'fetch',
        nameKey: 'mcpRegFetchName',
        descKey: 'mcpRegFetchDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers',
        server: {
            name: 'fetch',
            command: 'uvx',
            args: ['mcp-server-fetch'],
            autoApprove: ['fetch'],
        },
    },
    {
        id: 'time',
        nameKey: 'mcpRegTimeName',
        descKey: 'mcpRegTimeDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers',
        server: {
            name: 'time',
            command: 'uvx',
            args: ['mcp-server-time'],
            autoApprove: ['get_current_time', 'convert_time'],
        },
    },
    {
        id: 'playwright',
        nameKey: 'mcpRegPlaywrightName',
        descKey: 'mcpRegPlaywrightDesc',
        docsUrl: 'https://github.com/microsoft/playwright-mcp',
        server: {
            name: 'playwright',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
        },
    },
    {
        id: 'git',
        nameKey: 'mcpRegGitName',
        descKey: 'mcpRegGitDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
        server: {
            name: 'git',
            command: 'uvx',
            args: ['mcp-server-git'],
        },
    },
    {
        id: 'github',
        nameKey: 'mcpRegGithubName',
        descKey: 'mcpRegGithubDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
        server: {
            name: 'github',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
        },
    },
    {
        id: 'memory',
        nameKey: 'mcpRegMemoryName',
        descKey: 'mcpRegMemoryDesc',
        docsUrl: 'https://github.com/modelcontextprotocol/servers',
        server: {
            name: 'memory',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-memory'],
        },
    },
];
