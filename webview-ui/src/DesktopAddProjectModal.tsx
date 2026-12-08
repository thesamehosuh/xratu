import { AnimatePresence } from 'motion/react';
import { FolderOpen, FolderPlus, GitBranch, Globe, MessageSquare, X } from 'lucide-react';
import { useState } from 'react';
import type { Locale, Snapshot } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { MotionTransitionPanel, useSlidingIndicator } from './components/motion/primitives';
import { SidePanel } from './components/SidePanel';

type AddMode = 'open' | 'scratch' | 'init' | 'clone';

export function DesktopAddProjectModal({
    open,
    language,
    defaultParentDir,
    onClose,
    onOpenLocalFolder,
    onOpenScratch,
    onSnapshotChange,
}: {
    open: boolean;
    language: Locale;
    defaultParentDir?: string;
    onClose: () => void;
    onOpenLocalFolder: () => void;
    onOpenScratch?: () => void;
    onSnapshotChange: (next: Snapshot) => void;
}) {
    const labels = strings[language];
    const [mode, setMode] = useState<AddMode>('open');
    const [repoName, setRepoName] = useState('');
    const [parentDir, setParentDir] = useState(defaultParentDir ?? '');
    const [cloneUrl, setCloneUrl] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const { containerRef: tabsRef, indicatorRef: tabsPillRef } = useSlidingIndicator(
        `${open}:${mode}:${Boolean(onOpenScratch)}`,
        '[role="tab"][aria-selected="true"]',
    );

    const handleInit = async () => {
        if (!repoName.trim()) return;
        setBusy(true);
        setError(null);
        try {
            const res = await window.workspace.initGitProject({
                name: repoName.trim(),
                ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
            });
            if (res.status === 'ok') {
                onSnapshotChange(res.snapshot);
                setRepoName('');
                onClose();
            } else if (res.status === 'error') {
                setError(res.detail ?? labels[res.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    const handleClone = async () => {
        if (!cloneUrl.trim()) return;
        setBusy(true);
        setError(null);
        try {
            const res = await window.workspace.cloneGitProject({
                url: cloneUrl.trim(),
                ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
                ...(repoName.trim() ? { name: repoName.trim() } : {}),
            });
            if (res.status === 'ok') {
                onSnapshotChange(res.snapshot);
                setCloneUrl('');
                setRepoName('');
                onClose();
            } else if (res.status === 'error') {
                setError(res.detail ?? labels[res.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    return (
        <AnimatePresence>
        {open && (
        <SidePanel key="add-project-modal" label={labels.addProjectTitle} className="connection-drawer compact-dialog desktop-add-project-modal" onClose={onClose}>
            <div className="desktop-add-project-inner">
                <header className="desktop-add-project-head">
                    <h2>{labels.addProjectTitle}</h2>
                    <button type="button" className="ghost-btn small" aria-label={labels.close} onClick={onClose}>
                        <X size={15} />
                    </button>
                </header>

                <div ref={tabsRef} className="desktop-eco-tabs" role="tablist">
                    <span ref={tabsPillRef} className="xratu-sliding-pill desktop-eco-tab-pill" aria-hidden="true" />
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'open'}
                        className={`desktop-eco-tab${mode === 'open' ? ' active' : ''}`}
                        onClick={() => { setMode('open'); setError(null); }}
                    >
                        <FolderOpen size={13} /><span>{labels.addProjectOpenLocal}</span>
                    </button>
                    {onOpenScratch && (
                        <button
                            type="button"
                            role="tab"
                            aria-selected={mode === 'scratch'}
                            className={`desktop-eco-tab${mode === 'scratch' ? ' active' : ''}`}
                            onClick={() => { setMode('scratch'); setError(null); }}
                        >
                            <MessageSquare size={13} /><span>{labels.addProjectScratch}</span>
                        </button>
                    )}
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'init'}
                        className={`desktop-eco-tab${mode === 'init' ? ' active' : ''}`}
                        onClick={() => { setMode('init'); setError(null); }}
                    >
                        <GitBranch size={13} /><span>{labels.addProjectNewRepo}</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'clone'}
                        className={`desktop-eco-tab${mode === 'clone' ? ' active' : ''}`}
                        onClick={() => { setMode('clone'); setError(null); }}
                    >
                        <Globe size={13} /><span>{labels.addProjectCloneUrl}</span>
                    </button>
                </div>

                {error && <div className="settings-status error" role="alert">{error}</div>}

                <MotionTransitionPanel activeKey={mode}>
                {mode === 'open' && (
                    <div className="desktop-add-project-body xratu-add-hero">
                        <span className="xratu-surface-badge" aria-hidden="true">
                            <FolderOpen size={19} />
                        </span>
                        <p className="desktop-settings-hint">{labels.choosePrompt}</p>
                        <button
                            type="button"
                            className="settings-primary-action"
                            onClick={() => { onClose(); onOpenLocalFolder(); }}
                        >
                            <FolderPlus size={14} /><span>{labels.openFolder}</span>
                        </button>
                    </div>
                )}

                {mode === 'scratch' && onOpenScratch && (
                    <div className="desktop-add-project-body xratu-add-hero">
                        <span className="xratu-surface-badge" aria-hidden="true">
                            <MessageSquare size={19} />
                        </span>
                        <p className="desktop-settings-hint">{labels.addProjectScratchHelp}</p>
                        <button
                            type="button"
                            className="settings-primary-action"
                            onClick={() => { onClose(); onOpenScratch(); }}
                        >
                            <MessageSquare size={14} /><span>{labels.addProjectScratchBtn}</span>
                        </button>
                    </div>
                )}

                {mode === 'init' && (
                    <form
                        className="desktop-add-project-body"
                        onSubmit={(e) => { e.preventDefault(); void handleInit(); }}
                    >
                        <label className="desktop-field">
                            <span>{labels.addProjectNameLabel}</span>
                            <input
                                type="text"
                                dir="ltr"
                                value={repoName}
                                placeholder="my-next-app"
                                onChange={(e) => setRepoName(e.target.value)}
                            />
                        </label>
                        <label className="desktop-field">
                            <span>{labels.addProjectParentLabel}</span>
                            <input
                                type="text"
                                dir="ltr"
                                value={parentDir}
                                placeholder="~/Projects"
                                onChange={(e) => setParentDir(e.target.value)}
                            />
                        </label>
                        <div className="desktop-eco-actions">
                            <button type="button" className="settings-ghost-action" onClick={onClose}>{labels.cancel}</button>
                            <button type="submit" className="settings-primary-action" disabled={busy || !repoName.trim()}>
                                {labels.addProjectCreateBtn}
                            </button>
                        </div>
                    </form>
                )}

                {mode === 'clone' && (
                    <form
                        className="desktop-add-project-body"
                        onSubmit={(e) => { e.preventDefault(); void handleClone(); }}
                    >
                        <label className="desktop-field">
                            <span>{labels.addProjectUrlLabel}</span>
                            <input
                                type="text"
                                dir="ltr"
                                value={cloneUrl}
                                placeholder="https://github.com/owner/repo.git"
                                onChange={(e) => setCloneUrl(e.target.value)}
                            />
                        </label>
                        <div className="desktop-eco-grid">
                            <label className="desktop-field">
                                <span>{labels.addProjectParentLabel}</span>
                                <input
                                    type="text"
                                    dir="ltr"
                                    value={parentDir}
                                    placeholder="~/Projects"
                                    onChange={(e) => setParentDir(e.target.value)}
                                />
                            </label>
                            <label className="desktop-field">
                                <span>{labels.addProjectNameLabel}</span>
                                <input
                                    type="text"
                                    dir={repoName ? 'ltr' : 'auto'}
                                    value={repoName}
                                    placeholder={labels.addProjectNameAutomatic}
                                    onChange={(e) => setRepoName(e.target.value)}
                                />
                            </label>
                        </div>
                        <div className="desktop-eco-actions">
                            <button type="button" className="settings-ghost-action" onClick={onClose}>{labels.cancel}</button>
                            <button type="submit" className="settings-primary-action" disabled={busy || !cloneUrl.trim()}>
                                {labels.addProjectCloneBtn}
                            </button>
                        </div>
                    </form>
                )}
                </MotionTransitionPanel>
            </div>
        </SidePanel>
        )}
        </AnimatePresence>
    );
}
