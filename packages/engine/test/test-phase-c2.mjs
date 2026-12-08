import test from 'node:test';
import assert from 'node:assert/strict';
import {
    emptyGitStatus,
    isSafeBranchName,
    isSafeRelativeGitPath,
    parseBranchList,
    parseGitNumstat,
    parseGitPorcelainFiles,
    parseGitStatus,
    parseWorktreeList,
    sanitizeWorktreeSlug,
} from '../out/tooling/gitStatus.js';

test('parseGitStatus parses branch, upstream, ahead/behind, staged, modified, untracked and conflicts', () => {
    const stdout = [
        '## feat/phase-c2...origin/feat/phase-c2 [ahead 2, behind 1]',
        'M  src/a.ts',
        ' M src/b.ts',
        'MM src/c.ts',
        'A  src/d.ts',
        '?? notes.txt',
        'UU conflict.ts',
    ].join('\n');
    const summary = parseGitStatus(stdout);
    assert.equal(summary.isRepo, true);
    assert.equal(summary.branch, 'feat/phase-c2');
    assert.equal(summary.upstream, 'origin/feat/phase-c2');
    assert.equal(summary.ahead, 2);
    assert.equal(summary.behind, 1);
    assert.equal(summary.staged, 3);
    assert.equal(summary.modified, 2);
    assert.equal(summary.untracked, 1);
    assert.equal(summary.conflicted, 1);

    const detached = parseGitStatus('## HEAD (no branch)\n');
    assert.equal(detached.detached, true);
    assert.equal(detached.branch, null);

    const empty = emptyGitStatus();
    assert.equal(empty.isRepo, false);
});

test('parseGitPorcelainFiles + parseGitNumstat handle renames, C-quoting, binary and unsafe paths', () => {
    const porcelain = [
        '## main',
        'R  old.ts -> src/new.ts',
        'M  "src/file with spaces.ts"',
        '?? untracked.md',
        'M  ../escape.ts',
    ].join('\n');
    const files = parseGitPorcelainFiles(porcelain);
    assert.deepEqual(files.map((f) => [f.path, f.status, f.staged]), [
        ['src/new.ts', 'renamed', true],
        ['src/file with spaces.ts', 'modified', true],
        ['untracked.md', 'untracked', false],
    ]);

    const numstat = parseGitNumstat([
        '12\t4\tsrc/new.ts',
        '-\t-\tassets/logo.png',
        '3\t1\tsrc/{a => b}.ts',
    ].join('\n'));
    assert.deepEqual(numstat.get('src/new.ts'), { added: 12, removed: 4, binary: false });
    assert.deepEqual(numstat.get('assets/logo.png'), { added: 0, removed: 0, binary: true });
    assert.deepEqual(numstat.get('src/b.ts'), { added: 3, removed: 1, binary: false });
});

test('parseWorktreeList parses primary, detached, locked and prunable worktrees', () => {
    const porcelain = [
        'worktree /repo/main',
        'HEAD 1111111111111111111111111111111111111111',
        'branch refs/heads/main',
        '',
        'worktree /home/user/.xratu/worktrees/abc/feat-wt',
        'HEAD 2222222222222222222222222222222222222222',
        'branch refs/heads/xratu/feat-wt',
        'locked reason here',
        '',
        'worktree /tmp/detached',
        'HEAD 3333333333333333333333333333333333333333',
        'detached',
        'prunable gitdir file points to non-existent location',
    ].join('\n');
    const list = parseWorktreeList(porcelain);
    assert.equal(list.length, 3);
    assert.equal(list[0].branch, 'main');
    assert.equal(list[1].branch, 'xratu/feat-wt');
    assert.equal(list[1].locked, true);
    assert.equal(list[2].detached, true);
    assert.equal(list[2].prunable, true);
});

test('isSafeBranchName, parseBranchList, isSafeRelativeGitPath and sanitizeWorktreeSlug enforce guards', () => {
    assert.equal(isSafeBranchName('feat/phase-c2'), true);
    assert.equal(isSafeBranchName('--upload-pack=evil'), false);
    assert.equal(isSafeBranchName('bad..branch'), false);
    assert.equal(isSafeBranchName('bad name'), false);
    assert.deepEqual(parseBranchList('main\n-bad\nfeat/a\nmain\n'), ['feat/a', 'main']);

    assert.equal(isSafeRelativeGitPath('src/app.ts'), true);
    assert.equal(isSafeRelativeGitPath('../secret'), false);
    assert.equal(isSafeRelativeGitPath('/etc/passwd'), false);
    assert.equal(isSafeRelativeGitPath('C:\\Windows\\win.ini'), false);

    assert.equal(sanitizeWorktreeSlug('Fix Auth & Tests!!'), 'fix-auth-tests');
    assert.equal(sanitizeWorktreeSlug('پروژه تست', 'thread'), 'thread');
});
