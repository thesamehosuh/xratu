import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    checkoutGitBranch,
    commitGitChanges,
    createGitWorktree, retryGitWorktreeSetup,
    detectProjectScripts,
    detectT3Scripts,
    getGitBranches,
    getGitFileDiff,
    getGitStatus,
    listGitWorktrees,
    removeGitWorktree,
    searchProjectContent,
    stageGitFiles,
} from '../host/git-ops';
import { ProjectStore } from '../host/project-store';
import { TerminalManager } from '../host/terminal-manager';

function gitSync(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Xratu Test',
            GIT_AUTHOR_EMAIL: 'test@xratu.local',
            GIT_COMMITTER_NAME: 'Xratu Test',
            GIT_COMMITTER_EMAIL: 'test@xratu.local',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
        windowsHide: true,
    });
}

async function createTempRepo(): Promise<{ root: string; repoDir: string; appData: string }> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xratu-c2-'));
    const repoDir = path.join(root, 'repo');
    const appData = path.join(root, 'appdata');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(repoDir, { recursive: true });
    await mkdir(appData, { recursive: true });
    gitSync(repoDir, ['init', '-b', 'main']);
    gitSync(repoDir, ['config', 'user.name', 'Xratu Test']);
    gitSync(repoDir, ['config', 'user.email', 'test@xratu.local']);
    await writeFile(path.join(repoDir, 'README.md'), '# Demo Repo\nInitial line\n', 'utf8');
    await writeFile(
        path.join(repoDir, 'package.json'),
        JSON.stringify({ name: 'demo', scripts: { dev: 'echo dev-running', test: 'echo ok' } }, null, 2),
        'utf8',
    );
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '-m', 'Initial commit']);
    return { root, repoDir, appData };
}

test('git-ops: status, diff, stage, commit, branch checkout, worktree lifecycle + dirty guard', async () => {
    const { root, repoDir, appData } = await createTempRepo();
    try {
        // Modify tracked file + create untracked file
        await writeFile(path.join(repoDir, 'README.md'), '# Demo Repo\nUpdated line\nExtra line\n', 'utf8');
        await writeFile(path.join(repoDir, 'new.txt'), 'hello search target\n', 'utf8');

        const status = await getGitStatus(repoDir, repoDir);
        assert.equal(status.summary.isRepo, true);
        assert.equal(status.summary.branch, 'main');
        assert.equal(status.files.length, 2);
        assert.ok(status.totalAdded >= 3);

        const diff = await getGitFileDiff(repoDir, 'README.md');
        assert.equal(diff.binary, false);
        assert.ok(diff.added >= 2);
        assert.ok(diff.removed >= 1);
        assert.ok(diff.lines.some((l) => l.includes('+Updated line')));

        const staged = await stageGitFiles(repoDir, 'README.md', false);
        assert.equal(staged.ok, true);
        assert.equal(staged.summary?.staged, 1);

        const committed = await commitGitChanges(repoDir, 'Update README and add new.txt', true);
        assert.equal(committed.ok, true);
        assert.ok(committed.sha && committed.sha.length >= 7);
        assert.equal(committed.summary?.modified, 0);
        assert.equal(committed.summary?.untracked, 0);

        // Create second branch and switch
        gitSync(repoDir, ['branch', 'feature/demo']);
        const branches = await getGitBranches(repoDir);
        assert.deepEqual(branches.branches, ['feature/demo', 'main']);
        assert.equal(branches.current, 'main');

        const switched = await checkoutGitBranch(repoDir, 'feature/demo');
        assert.equal(switched.ok, true);
        assert.equal(switched.summary?.branch, 'feature/demo');

        // Reject unsafe branch names
        const badBranch = await checkoutGitBranch(repoDir, '--help');
        assert.equal(badBranch.ok, false);

        // Create isolated worktree with a setup script
        const wt = await createGitWorktree(appData, repoDir, {
            branch: 'xratu/isolated-test',
            setupScripts: [
                { id: 's1', name: 'setup', command: 'echo wt-setup-ran', icon: 'configure', runOnWorktreeCreate: true },
            ],
        });
        assert.equal(wt.ok, true);
        if (!wt.ok) throw new Error('expected ok');
        assert.equal(wt.branch, 'xratu/isolated-test');
        assert.ok(wt.setupOutput?.includes('wt-setup-ran'));

        const failedSetup = await retryGitWorktreeSetup(repoDir, wt, { setupScripts: [
            { id: 's1', name: 'setup', command: 'exit 1', icon: 'configure', runOnWorktreeCreate: true },
        ] });
        assert.ok(failedSetup.ok && failedSetup.setupFailed);
        const resumed = await retryGitWorktreeSetup(repoDir, wt, { setupScripts: [
            { id: 's1', name: 'setup', command: 'echo recovered', icon: 'configure', runOnWorktreeCreate: true },
        ] });
        assert.ok(resumed.ok && !resumed.setupFailed && resumed.setupOutput?.includes('recovered'));
        assert.equal(resumed.worktreePath, wt.worktreePath);
        assert.equal((await retryGitWorktreeSetup(repoDir, { ...wt, branch: 'other' }, {})).ok, false);
        const listed = await listGitWorktrees(repoDir);
        assert.equal(listed.length, 2);
        assert.equal(listed.filter((w) => w.isPrimary).length, 1);

        // Guard against removing dirty worktree without force
        await writeFile(path.join(wt.worktreePath, 'dirty.txt'), 'uncommitted work\n', 'utf8');
        const blockedRemove = await removeGitWorktree(repoDir, wt.worktreePath, false);
        assert.equal(blockedRemove.ok, false);
        assert.match(blockedRemove.error ?? '', /uncommitted/i);

        // Force remove succeeds cleanly
        const forcedRemove = await removeGitWorktree(repoDir, wt.worktreePath, true);
        assert.equal(forcedRemove.ok, true);
        assert.equal(forcedRemove.worktrees.length, 1);

        // Detect package.json scripts + content search
        const detected = await detectProjectScripts(repoDir);
        assert.equal(detected.length, 2);
        assert.equal(detected[0].name, 'dev');

        const search = await searchProjectContent(repoDir, 'search target');
        assert.equal(search.matches.length, 1);
        assert.equal(search.matches[0].file, 'new.txt');
        assert.equal(search.matches[0].line, 1);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('ProjectStore persists project scripts and approval rules cleanly', async () => {
    const { root, repoDir, appData } = await createTempRepo();
    try {
        const store = new ProjectStore(appData, 'en');
        const opened = await store.handle({ type: 'open', path: repoDir });
        assert.equal(opened.status, 'ok');
        const projectId = opened.snapshot.projects[0].id;

        const savedScripts = await store.handle({
            type: 'saveProjectScripts',
            projectId,
            scripts: [{ id: 'dev', name: 'dev', command: 'npm run dev', icon: 'play', runOnWorktreeCreate: true }],
        });
        assert.equal(savedScripts.status, 'ok');
        assert.equal(savedScripts.snapshot.projects[0].scripts?.length, 1);

        const withRule = await store.addProjectApprovalRule(projectId, 'cmd:npm test', 'Command: npm test');
        assert.equal(withRule.status, 'ok');
        assert.equal(withRule.snapshot.projects[0].approvalRules?.length, 1);
        assert.equal(withRule.snapshot.projects[0].approvalRules?.[0].scope, 'cmd:npm test');

        // Re-read from disk with fresh store instance
        const fresh = new ProjectStore(appData, 'en');
        const reread = await fresh.handle({ type: 'read' });
        assert.equal(reread.status, 'ok');
        assert.equal(reread.snapshot.projects[0].scripts?.[0].command, 'npm run dev');
        assert.equal(reread.snapshot.projects[0].approvalRules?.[0].scope, 'cmd:npm test');

        const persistedRaw = await readFile(path.join(appData, 'projects.json'), 'utf8');
        assert.ok(persistedRaw.includes('cmd:npm test'));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('TerminalManager spawns interactive shell, streams output, accepts input and cleans up', async () => {
    const { root, repoDir } = await createTempRepo();
    const events: string[] = [];
    const manager = new TerminalManager((event) => {
        if (event.type === 'terminalData') events.push(event.chunk);
    });
    try {
        const info = manager.create({
            projectId: '00000000-0000-4000-8000-000000000001',
            cwd: repoDir,
            title: 'test-shell',
            command: 'echo XRATU_TERM_MARKER_42',
        });
        assert.equal(info.running, true);
        assert.equal(manager.list().length, 1);

        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !events.join('').includes('XRATU_TERM_MARKER_42')) {
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(events.join('').includes('XRATU_TERM_MARKER_42'), `expected marker in terminal output, got: ${events.join('')}`);

        assert.equal(manager.resize(info.terminalId, 0, 24), false, 'resize rejects non-positive dimensions');
        if (process.platform === 'win32') {
            assert.equal(manager.resize(info.terminalId, 120, 40), false, 'non-PTY Windows shell fallback reports resize unsupported cleanly');
        } else {
            assert.equal(manager.resize(info.terminalId, 120, 40), true, 'resize applies to live PTY terminal');
        }

        const killed = await manager.kill(info.terminalId);
        assert.equal(killed, true);
        assert.equal(manager.resize(info.terminalId, 100, 30), false, 'resize returns false for killed terminal');
        assert.equal(manager.list().length, 0);

        // Exited terminal must report resize === false and shutdown cleanly without signaling reused PIDs
        let exited = false;
        const exitMgr = new TerminalManager((event) => {
            if (event.type === 'terminalExit') exited = true;
        });
        const shortTerm = exitMgr.create({
            projectId: '00000000-0000-4000-8000-000000000001',
            cwd: repoDir,
            title: 'quick-exit',
            command: 'exit 0',
        });
        const exitDeadline = Date.now() + 5000;
        while (Date.now() < exitDeadline && !exited) {
            await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(exited, true);
        assert.equal(exitMgr.resize(shortTerm.terminalId, 80, 24), false);
        await exitMgr.shutdown();
    } finally {
        await manager.shutdown();
        await rm(root, { recursive: true, force: true });
    }
});

test('project action discovery never imports automatic execution or shell syntax from package keys', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xratu-script-review-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    await writeFile(path.join(root, 't3.json'), JSON.stringify({
        scripts: [{ name: 'Setup', command: 'npm ci', icon: 'configure', runOnWorktreeCreate: true }],
    }));
    assert.deepEqual(await detectT3Scripts(root), [{ id: 't3-0', name: 'Setup', command: 'npm ci', icon: 'configure' }]);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { 'dev:local': 'dev', 'build && other': 'test' } }));
    assert.deepEqual((await detectProjectScripts(root)).map(s => s.command), ['npm run dev:local']);
    const scripts = Array.from({ length: 50 }, (_, index) => ({ name: 'task-' + index, command: 'echo ' + index }));
    await writeFile(path.join(root, 't3.json'), JSON.stringify({ scripts }));
    assert.equal((await detectT3Scripts(root)).length, scripts.length);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: Object.fromEntries(scripts.map(s => [s.name, s.command])) }));
    assert.equal((await detectProjectScripts(root)).length, scripts.length);
    await writeFile(path.join(root, 't3.json'), '{"scripts":[{}]}');
    await assert.rejects(detectT3Scripts(root));
});
