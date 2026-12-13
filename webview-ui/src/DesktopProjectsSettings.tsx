import { Archive, ChevronRight, Copy, FolderOpen, FolderPlus, GitBranch, ImagePlus, Pencil, Pin, Search, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { BridgeReply, Locale, ProjectedProject, ProjectPatch, Snapshot } from '../../desktop/shared/contracts';
import { CLI_ENGINES } from '../../packages/engine/src/engines/cliEngines';
import { getCatalogGeneration, useSharedCatalogCache, setSharedCatalog } from './modelCatalogClient';
import { strings } from '../../desktop/shared/strings';
import { Dropdown } from './components/Dropdown';
import { SettingsEmptyState, SettingsRow, SettingsSwitch } from './components/SettingsControls';
import { ProjectScripts } from './DesktopPermissionsSettings';
import { ProjectBadge, projectSymbols } from './components/ProjectBadge';
import { projectMonogram } from './desktopProjectIdentity';

type Props = {
    language: Locale;
    snapshot: Snapshot;
    project?: ProjectedProject;
    currentId?: string;
    onPick: (id?: string) => void;
    onOpenProject: () => void;
    onSnapshotChange: (snapshot: Snapshot) => void;
    onSaved: () => void;
    onClose: () => void;
    onWorktrees: () => void;
};

export function DesktopProjectsSettings(props: Props) {
    const { project, snapshot, language, onPick, onOpenProject } = props;
    const l = strings[language];
    const [query, setQuery] = useState('');
    const needle = query.trim().toLocaleLowerCase();
    const matches = [...snapshot.projects, ...snapshot.otherProjects ?? []]
        .filter(p => !p.scratch && [p.name, p.path, p.group].some(value => value?.toLocaleLowerCase().includes(needle)))
        .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    return <section className="settings-page preferences-page desktop-project-settings">
        <div className="settings-scroll xratu-settings-top" key={project?.id}>
            {project ? <ProjectDetail {...props} project={project} /> : <>
                <div className="xratu-skills-toolbar">
                    <label className="preference-search xratu-skills-search">
                        <Search size={14} />
                        <input type="search" dir="auto" placeholder={l.searchProjects} aria-label={l.searchProjects}
                            value={query} onChange={event => setQuery(event.target.value)} />
                    </label>
                    <button className="settings-primary-action" onClick={onOpenProject}><FolderPlus size={14} />{l.addProjectTitle}</button>
                </div>
                {!matches.length && <SettingsEmptyState title={needle ? l.projectEmpty : l.noProjects}
                    action={needle ? l.clearSearch : l.addProjectTitle} onAction={needle ? () => setQuery('') : onOpenProject} />}
                {[false, true].map(archived => {
                    const list = matches.filter(p => !!p.archived === archived);
                    if (!list.length) return null;
                    return <section key={String(archived)} className="settings-card preference-section">
                        <div className="settings-section-head"><h3>{archived ? l.projectArchived : l.projectActive}</h3></div>
                        <div className="xratu-settings-card">
                            {list.map(p => <button key={p.id} className="desktop-project-entry" onClick={() => onPick(p.id)}>
                                <ProjectBadge project={p} />
                                <span className="xratu-settings-row-main">
                                    <strong dir="auto">{p.name}</strong>
                                    <code className="desktop-eco-endpoint" dir="ltr">{p.path}</code>
                                </span>
                                {p.id === props.currentId && <span className="desktop-eco-pill is-accent">{l.projectCurrent}</span>}
                                {p.pinned && <Pin size={13} aria-label={l.projectPin} />}
                                <ChevronRight className={language === 'fa' ? 'rtl-flip' : ''} size={15} />
                            </button>)}
                        </div>
                    </section>;
                })}
            </>}
        </div>
    </section>;
}

async function thumbnail(file: File) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024) throw new Error();
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 96;
        const scale = 96 / Math.max(bitmap.width, bitmap.height);
        const w = bitmap.width * scale, h = bitmap.height * scale;
        canvas.getContext('2d')!.drawImage(bitmap, (96 - w) / 2, (96 - h) / 2, w, h);
        return canvas.toDataURL('image/png');
    } finally { bitmap.close(); }
}

function ProjectDetail({ language, project: p, snapshot, onPick, onSnapshotChange, onSaved, onClose, onWorktrees }: Props & { project: ProjectedProject }) {
    const l = strings[language];
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [confirm, setConfirm] = useState(false);
    const [icons, setIcons] = useState(false);
    const imageInput = useRef<HTMLInputElement>(null);
    const currentIcon = p.icon && 'tone' in p.icon ? p.icon : undefined;
    const symbol = currentIcon && 'symbol' in currentIcon ? currentIcon.symbol : undefined;
    const [customModel, setCustomModel] = useState(false);
    const [glyph, setGlyph] = useState(p.icon && 'text' in p.icon ? p.icon.text : projectMonogram(p.name));
    const [connection, setConnection] = useState(p.defaultCli?.engineId ?? p.modelOverride?.connectionId ?? '');
    const [model, setModel] = useState(p.defaultCli?.model ?? p.modelOverride?.model ?? '');
    const cli = CLI_ENGINES.find(engine => engine.id === connection);
    const catalogs = useSharedCatalogCache();
    const available = cli?.models ?? catalogs[connection] ?? [];
    const connections = snapshot.connections ?? [];
    useEffect(() => {
        if (!connection || cli || catalogs[connection]) return;
        const generation = getCatalogGeneration(connection);
        let active = true;
        const selected = connections.find(c => c.id === connection);
        if (!selected) return;
        void window.workspace.inspectConnectionModels({ connectionId: connection, useSavedKey: !!selected.auth })
            .then(reply => {
                if (active && generation === getCatalogGeneration(connection) && reply.status === 'models') setSharedCatalog(connection, reply.catalog ?? reply.models.map(id => ({ id })));
            }).catch(() => undefined);
        return () => { active = false; };
    }, [connection, cli, catalogs]);
    const choices = [...new Set([...(cli ? ['default'] : []), ...available.map(m => m.id), ...(model && !customModel ? [model] : [])])];
    const modelChanged = connection !== (p.defaultCli?.engineId ?? p.modelOverride?.connectionId)
        || model.trim() !== (p.defaultCli?.model ?? p.modelOverride?.model);
    const siblings = p.group ? [...snapshot.projects, ...snapshot.otherProjects ?? []]
        .filter(member => member.group === p.group && member.id !== p.id && !member.scratch) : [];
    const submit = async (operation: () => Promise<BridgeReply>, done?: () => void) => {
        setBusy(true);
        setError('');
        try {
            const reply = await operation();
            if (reply.status === 'ok') {
                onSnapshotChange(reply.snapshot);
                if (done) done();
                else onSaved();
            } else if (reply.status === 'error') setError(reply.detail ?? l[reply.code]);
        } catch { setError(l.invalidRequest); }
        finally { setBusy(false); }
    };
    const patch = (fields: ProjectPatch) => void submit(() => window.workspace.updateProject(p.id, fields));
    const textField = (field: 'name' | 'group', label: string) => <label className="desktop-field">
        <input key={p[field]} aria-label={label} dir="auto" defaultValue={p[field] ?? ''} maxLength={field === 'name' ? 128 : 80}
            placeholder={field === 'group' ? l.projectSeparate : undefined}
            onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') event.currentTarget.blur();
                if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = p[field] ?? ''; event.currentTarget.blur(); }
            }}
            onBlur={event => {
                const value = event.currentTarget.value.trim();
                if (!value && field === 'name') event.currentTarget.value = p.name;
                else if (value !== (p[field] ?? '')) patch({ [field]: value });
            }} />
    </label>;
    return <>
        {error && <p className="settings-status error" role="alert">{error}</p>}
        <section className="settings-card preference-section" aria-busy={busy}>
            <div className="desktop-project-identity">
                <button className="desktop-icon-trigger" aria-label={l.projectIcon} aria-expanded={icons} onClick={() => setIcons(!icons)}>
                    <ProjectBadge project={p} /><Pencil size={12} />
                </button>
                <div className="xratu-settings-row-main">
                    <div className="desktop-eco-row-head">
                        <strong dir="auto">{p.name}</strong>
                        {p.gitBranch && <span className="desktop-eco-pill" dir="ltr"><GitBranch size={11} />{p.gitBranch}</span>}
                    </div>
                    <button className="desktop-project-path" aria-label={l.copyPath} title={p.path}
                        onClick={() => void window.workspace.copyToClipboard(p.path)}>
                        <code dir="ltr" className="desktop-eco-endpoint">{p.path}</code><Copy size={12} />
                    </button>
                </div>
                {!p.archived && <button className="settings-ghost-action desktop-project-open" aria-label={l.projectOpen} disabled={busy}
                    onClick={() => void submit(() => window.workspace.selectProject(p.id), onClose)}>
                    <FolderOpen size={15} /><span>{l.projectOpen}</span>
                </button>}
            </div>
            <div className="preference-group xratu-settings-card">
                <SettingsRow title={l.projectName} control={textField('name', l.projectName)} />
                <SettingsRow title={l.projectIcon} control={<>
                    <button className="settings-ghost-action" aria-expanded={icons} onClick={() => setIcons(!icons)}><Pencil size={13} />{l.edit}</button>
                    <input type="file" hidden ref={imageInput} accept="image/png,image/jpeg,image/webp" onChange={async event => {
                        const file = event.target.files?.item(0);
                        event.target.value = '';
                        if (!file) return;
                        try { patch({ icon: { image: await thumbnail(file) } }); }
                        catch { setError(l.projectImageError); }
                    }} />
                    <button className="settings-ghost-action" onClick={() => imageInput.current?.click()}><ImagePlus size={14} />{l.projectImage}</button>
                </>} />
                {icons && <div className="xratu-settings-subpanel">
                    <div className="desktop-icon-choices" role="group" aria-label={l.projectIcon}>
                        {(Object.keys(projectSymbols) as Array<keyof typeof projectSymbols>).map(key => {
                            const Icon = projectSymbols[key];
                            return <button key={key} className="settings-ghost-action" aria-pressed={key === symbol}
                                title={l[`projectSymbol_${key}`]} aria-label={l[`projectSymbol_${key}`]} disabled={busy}
                                onClick={() => patch({ icon: { symbol: key, tone: currentIcon?.tone ?? 'teal' } })}>
                                <Icon size={16} />
                            </button>;
                        })}
                        <button className="settings-ghost-action" disabled={busy} onClick={() => patch({ icon: null })}>{l.projectAuto}</button>
                    </div>
                    <div className="desktop-icon-choices" role="group" aria-label={l.projectColor}>
                        {(['teal', 'sky', 'violet', 'indigo', 'rose', 'amber'] as const).map(tone =>
                            <button className="ghost-btn" key={tone} aria-label={l[`projectTone_${tone}`]} title={l[`projectTone_${tone}`]}
                                aria-pressed={currentIcon?.tone === tone} disabled={busy}
                                onClick={() => patch({ icon: symbol ? { symbol, tone } : { text: glyph.trim() || projectMonogram(p.name), tone } })}>
                                <ProjectBadge project={{ ...p, icon: symbol ? { symbol, tone } : { text: glyph || projectMonogram(p.name), tone } }} />
                            </button>)}
                    </div>
                    <div className="desktop-icon-choices">
                        <label className="desktop-field">{l.projectIconText}
                            <input dir="auto" value={glyph} maxLength={16} onChange={event => setGlyph([...new Intl.Segmenter().segment(event.target.value)].slice(0, 2).map(s => s.segment).join(''))} />
                        </label>
                        <button className="settings-ghost-action" disabled={busy || !glyph.trim()}
                            onClick={() => patch({ icon: { text: glyph, tone: currentIcon?.tone ?? 'teal' } })}>{l.projectSave}</button>
                    </div>
                </div>}
                <SettingsRow title={l.projectPin} control={<SettingsSwitch label={l.projectPin}
                    checked={!!p.pinned} disabled={busy} onChange={pinned => patch({ pinned })} />} />
                <SettingsRow title={p.archived ? l.projectArchived : l.projectArchive}
                    control={<button className="settings-ghost-action" disabled={busy} onClick={() => patch({ archived: !p.archived })}>
                        <Archive size={14} />{p.archived ? l.projectRestore : l.projectArchive}
                    </button>} />
            </div>
        </section>
        <section className="settings-card preference-section">
            <div className="settings-section-head"><span className="desktop-section-title-icon"><SlidersHorizontal size={14} /><h3>{l.projectDefaults}</h3></span></div>
            <div className="preference-group xratu-settings-card">
                <SettingsRow title={l.projectModel} control={<Dropdown label={l.projectModel} disabled={busy} value={connection}
                    options={[{ value: '', label: l.projectInherit }, ...connections.map(c => ({ value: c.id, label: c.label })),
                        ...CLI_ENGINES.map(engine => ({ value: engine.id, label: engine.shortLabel }))]}
                    onChange={id => {
                        setConnection(id);
                        setCustomModel(false);
                        const engine = CLI_ENGINES.find(c => c.id === id);
                        setModel(engine ? snapshot.engineConfig?.cliModels?.[engine.id] ?? 'default' : connections.find(c => c.id === id)?.model ?? '');
                        if (!id) void submit(() => window.workspace.setProjectModelOverride(p.id, null));
                    }} />} />
                {connection && <SettingsRow title={l.modelName} control={<>
                    <Dropdown label={l.modelName} disabled={busy} value={customModel ? '' : model}
                        options={[...choices.map(value => ({ value, label: cli && value === 'default' ? l.defaultBadge : value })), { value: '', label: l.projectCustomModel }]}
                        onChange={value => {
                            setCustomModel(!value);
                            if (value) setModel(value);
                        }} />
                    {(customModel || !choices.length) && <label className="desktop-field"><input dir="ltr" aria-label={l.projectCustomModel}
                        maxLength={256} value={model} onChange={event => setModel(event.target.value)} /></label>}
                    <button className="settings-primary-action" disabled={busy || !model.trim() || !modelChanged}
                        onClick={() => cli ? patch({ defaultCli: { engineId: cli.id, model } })
                            : void submit(() => window.workspace.setProjectModelOverride(p.id, { connectionId: connection, model }))}>{l.projectSave}</button>
                </>} />}
                <SettingsRow title={l.projectPermission} control={<Dropdown label={l.projectPermission} disabled={busy} value={p.defaultMode ?? 'full'}
                    options={[{ value: 'full', label: l.modeFull }, { value: 'ask', label: l.modeAsk }, { value: 'auto-edit', label: l.modeAutoEdit }, { value: 'plan', label: l.modePlan }]}
                    onChange={value => patch({ defaultMode: value as ProjectPatch['defaultMode'] })} />} />
                <SettingsRow title={l.projectWorkspace} control={<Dropdown label={l.projectWorkspace} disabled={busy} value={p.defaultWorkspace ?? 'local'}
                    options={[{ value: 'local', label: l.projectLocal }, { value: 'worktree', label: l.gitWorktreeLabel }]}
                    onChange={value => patch({ defaultWorkspace: value === 'local' ? 'local' : 'worktree' })} />} />
            </div>
        </section>
        <ProjectScripts project={p} language={language} onSnapshotChange={onSnapshotChange} />
        <section className="settings-card preference-section">
            <div className="settings-section-head"><span className="desktop-section-title-icon"><GitBranch size={14} /><h3>{l.projectCheckouts}</h3></span>
                <button className="settings-ghost-action" onClick={onWorktrees}><GitBranch size={13} />{l.settingsWorktrees}</button>
            </div>
            <div className="preference-group xratu-settings-card">
                <SettingsRow title={l.projectGroup} description={l.projectGroupHint} control={textField('group', l.projectGroup)} />
                {siblings.map(member => <button key={member.id} className="desktop-project-entry" onClick={() => onPick(member.id)}>
                    <ProjectBadge project={member} />
                    <span className="xratu-settings-row-main">
                        <strong dir="auto">{member.name}</strong>
                        <code dir="ltr" className="desktop-eco-endpoint">{member.path}</code>
                    </span>
                    {member.archived && <span className="desktop-eco-pill">{l.projectArchived}</span>}
                    <ChevronRight className={language === 'fa' ? 'rtl-flip' : ''} size={15} />
                </button>)}
            </div>
            <div className="preference-group xratu-settings-card">
                <SettingsRow title={l.removeProject} description={confirm ? l.projectRemoveHint : undefined} control={<>
                    {confirm && <button className="settings-ghost-action" onClick={() => setConfirm(false)}>{l.cancel}</button>}
                    <button className="settings-ghost-action is-danger" disabled={busy}
                        onClick={() => confirm ? void submit(() => window.workspace.removeProject(p.id), () => onPick()) : setConfirm(true)}>
                        <Trash2 size={13} />{l.removeProject}
                    </button>
                </>} />
            </div>
        </section>
    </>;
}
