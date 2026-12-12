import { z } from 'zod';
import { projectFilePath } from './text-attachment';
import { proxyRouteSpecSchema } from './network';

const id = z.uuid();
const opaqueId = z.string().min(1).max(128);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const safePath = z.string().min(1).max(4096).refine((v) => !v.includes('\0'));

// ---------------------------------------------------------------------------
// Project Scripts (dev / test / lint / build / setup / debug)
// ---------------------------------------------------------------------------
export const projectScriptIcon = z.enum(['play', 'test', 'lint', 'build', 'configure', 'debug']);
export type ProjectScriptIcon = z.infer<typeof projectScriptIcon>;

export const projectScript = z.strictObject({
    id: opaqueId,
    name: z.string().trim().min(1).max(64),
    command: z.string().trim().min(1).max(2048),
    icon: projectScriptIcon,
    runOnWorktreeCreate: z.boolean().optional(),
});
export type ProjectScript = z.infer<typeof projectScript>;

export const saveProjectScriptsCmd = z.strictObject({
    type: z.literal('saveProjectScripts'),
    projectId: id,
    scripts: z.array(projectScript),
});
export type SaveProjectScriptsInput = Omit<z.input<typeof saveProjectScriptsCmd>, 'type'>;

// ---------------------------------------------------------------------------
// Persistent Project-Scoped Approval Rules
// ---------------------------------------------------------------------------
export const projectApprovalRule = z.strictObject({
    id: opaqueId,
    scope: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(160),
    createdAt: timestamp,
});
export type ProjectApprovalRule = z.infer<typeof projectApprovalRule>;

export const saveProjectApprovalRulesCmd = z.strictObject({
    type: z.literal('saveProjectApprovalRules'),
    projectId: id,
    rules: z.array(projectApprovalRule).max(64),
});
export type SaveProjectApprovalRulesInput = Omit<z.input<typeof saveProjectApprovalRulesCmd>, 'type'>;

// ---------------------------------------------------------------------------
// Explicit User Git & Worktree Operations (separate from shadow-Git checkpoints)
// ---------------------------------------------------------------------------
export const gitStatusSummary = z.strictObject({
    isRepo: z.boolean(),
    branch: z.string().max(256).nullable(),
    detached: z.boolean(),
    upstream: z.string().max(256).nullable(),
    ahead: z.int().min(0),
    behind: z.int().min(0),
    staged: z.int().min(0),
    modified: z.int().min(0),
    untracked: z.int().min(0),
    conflicted: z.int().min(0),
});
export type GitStatusSummaryDto = z.infer<typeof gitStatusSummary>;

export const gitChangedFile = z.strictObject({
    path: projectFilePath,
    status: z.enum(['modified', 'added', 'deleted', 'renamed', 'untracked', 'conflicted']),
    staged: z.boolean(),
    unstaged: z.boolean(),
    added: z.int().min(0),
    removed: z.int().min(0),
    binary: z.boolean(),
});
export type GitChangedFileDto = z.infer<typeof gitChangedFile>;

export const worktreeInfo = z.strictObject({
    path: safePath,
    head: z.string().max(64).nullable(),
    branch: z.string().max(256).nullable(),
    detached: z.boolean(),
    bare: z.boolean(),
    locked: z.boolean(),
    prunable: z.boolean(),
    isPrimary: z.boolean().optional(),
});
export type WorktreeInfo = z.infer<typeof worktreeInfo>;

export const gitStatusCmd = z.strictObject({
    type: z.literal('gitStatus'),
    projectId: id,
    sessionId: id.optional(),
});
export const gitBranchesCmd = z.strictObject({
    type: z.literal('gitBranches'),
    projectId: id,
    sessionId: id.optional(),
});
export const gitCheckoutCmd = z.strictObject({
    type: z.literal('gitCheckout'),
    projectId: id,
    branch: z.string().trim().min(1).max(255),
    sessionId: id.optional(),
});
export const gitDiffCmd = z.strictObject({
    type: z.literal('gitDiff'),
    projectId: id,
    filePath: projectFilePath,
    staged: z.boolean().optional(),
    sessionId: id.optional(),
});
export const gitStageCmd = z.strictObject({
    type: z.literal('gitStage'),
    projectId: id,
    filePath: projectFilePath.optional(),
    unstage: z.boolean().optional(),
    sessionId: id.optional(),
});
export const gitCommitCmd = z.strictObject({
    type: z.literal('gitCommit'),
    projectId: id,
    message: z.string().trim().min(1).max(4096),
    stageAll: z.boolean().optional(),
    sessionId: id.optional(),
});
export const listWorktreesCmd = z.strictObject({
    type: z.literal('listWorktrees'),
    projectId: id,
});
export const createWorktreeCmd = z.strictObject({
    type: z.literal('createWorktree'),
    projectId: id,
    sessionId: id,
    branch: z.string().trim().min(1).max(128).optional(),
    baseRef: z.string().trim().min(1).max(255).optional(),
});
export const removeWorktreeCmd = z.strictObject({
    type: z.literal('removeWorktree'),
    projectId: id,
    worktreePath: safePath,
    force: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Interactive Bottom Terminal Drawer
// ---------------------------------------------------------------------------
export const terminalInfo = z.strictObject({
    terminalId: opaqueId,
    projectId: id,
    sessionId: id.optional(),
    title: z.string().max(128),
    cwd: safePath,
    shell: z.string().max(128),
    running: z.boolean(),
    exitCode: z.number().int().nullable(),
    proxyRoute: proxyRouteSpecSchema.optional(),
    scrollback: z.string().max(131_072).optional(),
});
export type TerminalInfo = z.infer<typeof terminalInfo>;

export const terminalCreateCmd = z.strictObject({
    type: z.literal('terminalCreate'),
    projectId: id,
    sessionId: id.optional(),
    title: z.string().trim().min(1).max(128).optional(),
    command: z.string().trim().min(1).max(2048).optional(),
    proxyRoute: proxyRouteSpecSchema.optional(),
    cols: z.int().min(20).max(400).optional(),
    rows: z.int().min(4).max(120).optional(),
});
export const terminalWriteCmd = z.strictObject({
    type: z.literal('terminalWrite'),
    terminalId: opaqueId,
    data: z.string().max(65_536),
});
export const terminalResizeCmd = z.strictObject({
    type: z.literal('terminalResize'),
    terminalId: opaqueId,
    cols: z.int().min(20).max(400),
    rows: z.int().min(4).max(120),
});
export const terminalKillCmd = z.strictObject({
    type: z.literal('terminalKill'),
    terminalId: opaqueId,
});
export const terminalListCmd = z.strictObject({
    type: z.literal('terminalList'),
    projectId: id.optional(),
});

// ---------------------------------------------------------------------------
// Workspace Content Search (Ctrl+Shift+F)
// ---------------------------------------------------------------------------
export const searchMatch = z.strictObject({
    file: projectFilePath,
    line: z.int().min(1),
    text: z.string().max(1024),
});
export type SearchMatch = z.infer<typeof searchMatch>;

export const searchProjectContentCmd = z.strictObject({
    type: z.literal('searchProjectContent'),
    projectId: id,
    sessionId: id.optional(),
    query: z.string().trim().min(1).max(256),
});

export const detectProjectScriptsCmd = z.strictObject({
    type: z.literal('detectProjectScripts'),
    source: z.enum(['package', 't3']).optional(),
    projectId: id,
    sessionId: id.optional(),
});

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------
export const workbenchReplies = [
    z.strictObject({
        status: z.literal('gitStatus'),
        summary: gitStatusSummary,
        cwd: safePath,
        isWorktree: z.boolean(),
        worktreeBranch: z.string().max(256).optional(),
        files: z.array(gitChangedFile).max(500),
        totalAdded: z.int().min(0),
        totalRemoved: z.int().min(0),
    }),
    z.strictObject({
        status: z.literal('gitBranches'),
        branches: z.array(z.string().max(256)).max(500),
        current: z.string().max(256).nullable(),
    }),
    z.strictObject({
        status: z.literal('gitDiff'),
        filePath: projectFilePath,
        lines: z.array(z.string().max(32_769)).max(1200),
        added: z.int().min(0),
        removed: z.int().min(0),
        binary: z.boolean(),
        truncated: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('gitAction'),
        ok: z.boolean(),
        sha: z.string().max(64).optional(),
        message: z.string().max(1024).optional(),
        summary: gitStatusSummary.optional(),
    }),
    z.strictObject({
        status: z.literal('worktrees'),
        worktrees: z.array(worktreeInfo).max(64),
    }),
    z.strictObject({
        status: z.literal('worktreeReady'),
        worktreePath: safePath,
        branch: z.string().max(256),
        setupOutput: z.string().max(32_768).optional(),
    }),
    z.strictObject({
        status: z.literal('terminalCreated'),
        terminal: terminalInfo,
    }),
    z.strictObject({
        status: z.literal('terminalList'),
        terminals: z.array(terminalInfo).max(24),
    }),
    z.strictObject({
        status: z.literal('terminalAck'),
        ok: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('searchMatches'),
        query: z.string().max(256),
        matches: z.array(searchMatch).max(200),
        truncated: z.boolean(),
    }),
    z.strictObject({
        status: z.literal('detectedScripts'),
        scripts: z.array(projectScript),
    }),
] as const;

export const workbenchCommands = [
    saveProjectScriptsCmd,
    saveProjectApprovalRulesCmd,
    gitStatusCmd,
    gitBranchesCmd,
    gitCheckoutCmd,
    gitDiffCmd,
    gitStageCmd,
    gitCommitCmd,
    listWorktreesCmd,
    createWorktreeCmd,
    removeWorktreeCmd,
    terminalCreateCmd,
    terminalWriteCmd,
    terminalResizeCmd,
    terminalKillCmd,
    terminalListCmd,
    searchProjectContentCmd,
    detectProjectScriptsCmd,
] as const;

export type TerminalCreateInput = Omit<z.input<typeof terminalCreateCmd>, 'type'>;
export type CreateWorktreeInput = Omit<z.input<typeof createWorktreeCmd>, 'type'>;
export type GitCommitInput = Omit<z.input<typeof gitCommitCmd>, 'type'>;
