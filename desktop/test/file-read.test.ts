import { deepEqual, equal, rejects } from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { EditConflict, previewEdit, replaceReviewedFile } from '../host/project-edit';
import { TurnEdit } from '../host/turn-edit';
import { readProjectFile } from '../host/read-project-file';
import { attachTextToPrompt, resolveTextFile, workspaceFiles } from '../host/workspace-context';
import { projectFilePath, textAttachmentLimit } from '../shared/text-attachment';
import { markdownProseDirection, textDirection } from '../../webview-ui/src/textDirection';

test('reads bounded saved UTF-8 within a canonical project', async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'xratu-read-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    await mkdir(path.join(project, 'پوشه'), { recursive: true });
    await writeFile(path.join(project, 'پوشه', 'notes.txt'), 'نمونه');
    equal((await readProjectFile(project, { path: 'پوشه/notes.txt' })).text, 'نمونه');
    await writeFile(path.join(project, 'large.txt'), 'x'.repeat(32_769));
    await writeFile(path.join(project, 'bytes.txt'), Buffer.from([0, 255, 128]));
    await writeFile(path.join(root, 'outside.txt'), 'Private file');
    await symlink(root, path.join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const name of ['large.txt', 'bytes.txt', 'پوشه', 'alias/outside.txt', '../outside.txt',
        'C:/outside.txt', '/outside.txt', '\\\\example.invalid\\share', '.git/config']) {
        await rejects(readProjectFile(project, { path: name }));
    }
});

test('lists selected workspace context and resolves bounded text without following aliases', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'xratu-context-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const outside = path.join(root, 'outside');
    const project = path.join(root, 'project');
    const data = path.join(project, 'app-data');
    for (const dir of [outside, data, path.join(project, 'پوشه'), path.join(project, '.git'), path.join(project, 'node_modules')]) {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'note.txt'), 'نمونه');
    }
    await symlink(outside, path.join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const { names, truncated } = await workspaceFiles(project, data);
    deepEqual(names, ['پوشه/note.txt']);
    equal(truncated, false);
    for (const name of ['alias/note.txt', 'app-data/note.txt', 'missing.txt']) {
        await rejects(resolveTextFile(project, data, { kind: 'reference', path: name }));
    }
    for (const name of ['../note.txt', 'C:/note.txt', 'x\\note.txt', 'x/AUX.txt', '.git/index', 'foo.txt:stream']) {
        equal(projectFilePath.safeParse(name).success, false);
    }
    const note = await resolveTextFile(project, data, { kind: 'reference', path: 'پوشه/note.txt' });
    equal(note.text, 'نمونه');
    equal(note.metadata.path, 'پوشه/note.txt');
    for (const bytes of [Buffer.from([0]), Buffer.from([255]), Buffer.alloc(textAttachmentLimit + 1, 97)]) {
        await rejects(resolveTextFile(project, data, { kind: 'upload', name: 'code.txt', dataBase64: bytes.toString('base64') }));
    }
    equal(attachTextToPrompt('Summarize', 'code.md', '```\ncontent\n```'),
        'Summarize\n\n[Attached file: "code.md"]\n~~~\n```\ncontent\n```\n~~~');
});

// The mixed-language and code-fence regressions from T3 Code's textDirection.test.ts.
test('chooses the direction of prose independently of a leading English term or code fence', () => {
    equal(textDirection('StrictMode: يعيد الـ render مرتين في التطوير'), 'rtl');
    equal(textDirection('translate the label مرحبا for the login screen'), 'ltr');
    equal(textDirection('42 - 7 ✓'), undefined);
    equal(markdownProseDirection('שלום, הנה השגיאה:\n```\nError: cannot find module react dom client'), 'rtl');
    equal(markdownProseDirection('Should I edit `useMemo` or keep it?'), 'ltr');
});

test('an overwrite preserves BOM and CRLF and refuses stale reviewed bytes', async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'xratu-edit-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'sample.txt');
    await writeFile(file, '\uFEFFBefore.\r\n');
    const input = { path: 'sample.txt', new_content: 'After.\n' };
    const reviewed = await previewEdit(root, input);
    equal(reviewed.bytes.toString('utf8'), '\uFEFFAfter.\r\n');
    await writeFile(file, 'External change.\n');
    await rejects(replaceReviewedFile(root, reviewed.current, reviewed.bytes), EditConflict);
    equal(await readFile(file, 'utf8'), 'External change.\n');
    const fresh = await previewEdit(root, input);
    await replaceReviewedFile(root, fresh.current, fresh.bytes);
    equal(await readFile(file, 'utf8'), 'After.\n');
    for (const mode of ['create', 'append', 'replace']) await rejects(previewEdit(root, { ...input, mode }));
    for (const path of ['../sample.txt', '.git/config', 'NUL.txt', 'sample.txt.', 'sample.txt:stream']) {
        await rejects(previewEdit(root, { ...input, path }));
    }
});

test('an interrupted approval cannot execute a write while its receipt is being saved', { timeout: 5000 }, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'xratu-edit-interrupt-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'sample.txt');
    await writeFile(file, 'Before.\n');
    const controller = new AbortController();
    const savingApproval = Promise.withResolvers<void>();
    const finishSave = Promise.withResolvers<void>();
    const pendingSaved = Promise.withResolvers<void>();
    const edit = new TurnEdit(root, path.join(root, 'profile', 'checkpoints.git'), path.join(root, 'profile'), async () => {
        if (edit.receipt?.state === 'pending') pendingSaved.resolve();
        if (edit.receipt?.state === 'approved') {
            savingApproval.resolve();
            await finishSave.promise;
        }
    });
    const call = { id: 'proposed', name: 'write_file', argumentsJson: '{}',
        arguments: { path: 'sample.txt', new_content: 'After.\n' } };
    const approval = edit.request([call], controller.signal);
    await pendingSaved.promise;
    await setImmediate();
    equal(edit.resolve(edit.visibleReceipt!.id, true), true);
    await savingApproval.promise;
    controller.abort();
    finishSave.resolve();
    const decisions = await approval;
    equal(decisions[call.id], undefined);
    equal((await edit.execute(call, controller.signal)).isError, true);
    equal(await readFile(file, 'utf8'), 'Before.\n');
});
