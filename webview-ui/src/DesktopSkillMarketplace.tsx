import { ArrowLeft, ArrowUpRight, BadgeCheck, Check, ChevronRight, Download, Flame, RefreshCw, Search, TrendingUp, Trophy, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BridgeReply, Locale, ProjectedProject } from '../../desktop/shared/contracts';
import type { BrowseSkills, DesktopSkillView, MarketEntry, SkillPreview } from '../../desktop/shared/ecosystem-contracts';
import { strings } from '../../desktop/shared/strings';
import { monogramTone, projectMonogram } from './desktopProjectIdentity';
import { Dropdown } from './components/Dropdown';
import { SettingsEmptyState, SettingsSegmented } from './components/SettingsControls';

function listing(entry: MarketEntry) {
    return 'https://skills.sh/' + entry.source + '/' + entry.skillId;
}

function Publisher({ item }: { item: MarketEntry }) {
    const owner = item.source.split('/')[0];
    return <span aria-hidden="true" className={'xratu-monogram-badge ' + monogramTone(owner)}>{projectMonogram(owner)}</span>;
}

function History({ data, label }: { data: number[]; label: string }) {
    const min = Math.min(...data);
    const range = Math.max(1, Math.max(...data) - min);
    const points = data.map((n, i) => (i * 68 / (data.length - 1)) + ',' + (21 - 18 * (n - min) / range));
    return <svg viewBox="0 0 68 24" className="desktop-market-history" role="img" aria-label={label}>
        <title>{label + ' ' + data.join(', ')}</title>
        <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.5" />
    </svg>;
}

export function DesktopSkillMarketplace({ language, project, skills, initialSkill, scopePicker, onInstalled }: {
    initialSkill?: DesktopSkillView;
    scopePicker: ReactNode;
    language: Locale;
    project?: ProjectedProject;
    skills: DesktopSkillView[];
    onInstalled: (skills: DesktopSkillView[], name: string) => void;
}) {
    const l = strings[language];
    const [feed, setFeed] = useState<BrowseSkills['feed']>('all-time');
    const [input, setInput] = useState(initialSkill?.name ?? '');
    const query = input.trim();
    const [page, setPage] = useState(0);
    const [revision, setRevision] = useState(0);
    const [entries, setEntries] = useState<MarketEntry[]>([]);
    const [more, setMore] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [selected, setSelected] = useState<MarketEntry>();
    const [section, setSection] = useState<'instructions' | 'files'>('instructions');
    const reviewId = useRef(0);
    const [preview, setPreview] = useState<SkillPreview>();
    const [installing, setInstalling] = useState(false);
    const [scope, setScope] = useState<'global' | 'project'>(project && initialSkill?.source !== 'global-xratu' ? 'project' : 'global');
    const root = useRef<HTMLElement>(null);
    const scroll = useRef(0);
    const number = new Intl.NumberFormat(language, { notation: 'compact' });
    const describe = (reply?: BridgeReply) => reply?.status === 'skillMarketError' ? l[reply.reason]
        : reply?.status === 'error' ? l[reply.code] : l.marketNetwork;
    useEffect(() => {
        let active = true;
        setError('');
        setLoading(true);
        if (!page) { setEntries([]); setMore(false); }
        if (query.length === 1) { setLoading(false); return; }
        const timer = setTimeout(async () => {
            const result = await window.workspace.browseSkills({ feed, query, page }).catch(() => undefined);
            if (!active) return;
            if (result?.status === 'skillCatalog') {
                setEntries(previous => [...new Map([...(page ? previous : []), ...result.entries].map(item => [listing(item), item])).values()]);
                setMore(result.hasMore);
            } else setError(describe(result));
            setLoading(false);
        }, query ? 350 : 0);
        return () => { active = false; clearTimeout(timer); };
    }, [query, feed, page, revision, language]);

    const review = async (item: MarketEntry) => {
        const container = root.current?.closest('.settings-scroll');
        if (container && !selected) { scroll.current = container.scrollTop; container.scrollTop = 0; }
        const id = ++reviewId.current;
        setSection('instructions');
        setSelected(item);
        setError('');
        setLoading(true);
        const result = await window.workspace.previewSkill(item.source, item.skillId, project?.id).catch(() => undefined);
        if (id !== reviewId.current) return;
        if (result?.status === 'skillPreview') setPreview(result);
        else setError(describe(result));
        setLoading(false);
    };
    const install = async () => {
        if (!preview) return;
        setInstalling(true);
        setError('');
        const result = await window.workspace.installSkill(preview.token, scope, project?.id, existing?.market?.revision).catch(() => undefined);
        setInstalling(false);
        if (result?.status === 'skillsState') onInstalled(result.skills, preview.name);
        else { setPreview(undefined); setError(describe(result)); }
    };
    const changeQuery = (text: string) => { setInput(text); setPage(0); };
    const existing = skills.find(skill => skill.name === selected?.skillId && skill.source === scope + '-xratu');
    const conflict = !!existing && existing.market?.source !== selected?.source;
    const current = !!preview && !conflict && existing?.market?.revision === preview.revision;
    const status = error && <p className="settings-status error" role="alert">{error}</p>;
    return <section ref={root} className="settings-card preference-section desktop-skill-market" aria-busy={loading || installing}>
        {selected ? <>
            <div className="settings-section-head">
                <button className="settings-ghost-action" disabled={installing} onClick={() => {
                    reviewId.current++; setLoading(false);
                    setPreview(undefined); setSelected(undefined); setError('');
                    requestAnimationFrame(() => root.current?.closest('.settings-scroll')?.scrollTo(0, scroll.current));
                }}><ArrowLeft size={14} className={language === 'fa' ? 'rtl-flip' : ''} />{l.mcpTabMarketplace}</button>
                <button className="settings-ghost-action" onClick={() => void window.workspace.openExternalUrl(listing(selected))}>
                    {l.marketOpen}<ArrowUpRight size={13} />
                </button>
            </div>
            <div className="xratu-settings-card">
                <div className="desktop-project-entry">
                    <Publisher item={selected} />
                    <div className="xratu-settings-row-main">
                        <strong dir="ltr">{selected.skillId}</strong>
                        <code dir="ltr" className="desktop-eco-endpoint">{selected.source}</code>
                    </div>
                    <span className="desktop-market-count"><Download size={13} />{number.format(selected.installs)}</span>
                </div>
                {loading && <p className="xratu-card-pad" role="status">{l.marketLoading}</p>}
                {preview && <>
                    <div className="xratu-settings-subpanel desktop-skill-review">
                        <div className="desktop-market-toolbar">
                            <SettingsSegmented<'instructions' | 'files'> label={l.marketPreview} value={section} onChange={setSection}
                                options={[{ value: 'instructions', label: 'SKILL.md' },
                                    { value: 'files', label: l.files + ' (' + preview.files.length.toLocaleString(language) + ')' }]} />
                            <bdi dir="auto" className="xratu-settings-row-desc">{new Intl.NumberFormat(language, { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 1 }).format(preview.bytes / 1000)}</bdi>
                        </div>
                        {section === 'instructions'
                            ? <pre dir="auto" tabIndex={0} aria-label={l.skillsBodyLabel}>{preview.content}</pre>
                            : <pre dir="ltr" tabIndex={0} aria-label={l.files}>{preview.files.join('\n')}</pre>}
                    </div>
                    <div className="desktop-install-bar">
                        <Dropdown label={l.marketScope} disabled={installing}
                            value={scope} onChange={value => setScope(value === 'project' ? 'project' : 'global')}
                            options={[...(project ? [{ value: 'project', label: project.name }] : []),
                                { value: 'global', label: l.mcpScopeGlobal }]} />
                        <button className="settings-primary-action" disabled={installing || conflict || current} onClick={() => void install()}>
                            {current ? <Check size={14} /> : <Download size={14} />}{installing ? l.marketInstalling : current ? l.marketCurrent : existing ? l.marketUpdate : l.marketInstall}
                        </button>
                        <code dir="ltr" className="desktop-eco-endpoint">{scope === 'project' ? project?.path : '~'}/.xratu/skills/{preview.name}</code>
                        {(conflict || (!existing && skills.some(s => s.name === preview.name))) &&
                            <p className="xratu-settings-row-desc">{conflict ? l.marketConflict : l.marketCollision}</p>}
                    </div>
                </>}
            </div>
            {status}
            {error && <button className="settings-ghost-action" onClick={() => void review(selected)}>{l.marketReview}</button>}
        </> : <>
            <div className="xratu-skills-toolbar">
                <div className="preference-search xratu-skills-search">
                    <Search size={14} />
                    <input type="search" dir="auto" maxLength={160} value={input} placeholder={l.marketSearch}
                        aria-label={l.marketSearch} onChange={event => changeQuery(event.target.value)} />
                    {input && <button className="ghost-btn small" aria-label={l.clearSearch} onClick={() => changeQuery('')}><X size={13} /></button>}
                </div>
                {scopePicker}
                <button className="ghost-btn small" aria-label={l.refresh} onClick={() => { setPage(0); setRevision(r => r + 1); }}><RefreshCw size={14} /></button>
            </div>
            <div className="desktop-market-toolbar">
                {query ? <strong>{l.marketResults}</strong> : <SettingsSegmented<BrowseSkills['feed']> label={l.marketFeed} value={feed} options={[
                    { value: 'all-time', label: l.marketAll, content: <><Trophy size={13} />{l.marketAll}</> },
                    { value: 'trending', label: l.marketTrending, content: <><TrendingUp size={13} />{l.marketTrending}</> },
                    { value: 'hot', label: l.marketHot, content: <><Flame size={13} />{l.marketHot}</> },
                ]} onChange={value => { setPage(0); setFeed(value); }} />}
                <button className="desktop-market-link" dir="ltr" onClick={() => void window.workspace.openExternalUrl('https://skills.sh/')}>skills.sh<ArrowUpRight size={13} /></button>
            </div>
            {entries.length > 0 && <div className="xratu-settings-card">
                {entries.map((item, index) => {
                    const local = skills.some(s => s.name === item.skillId && s.market?.source === item.source);
                    const supported = item.source.includes('/');
                    return <button className="desktop-project-entry" title={supported ? l.marketReview : l.marketOpen} key={listing(item)} disabled={loading}
                        onClick={() => supported ? void review(item) : void window.workspace.openExternalUrl(listing(item))}>
                        {!query && <span className="desktop-market-rank">{(index + 1).toLocaleString(language)}</span>}
                        <Publisher item={item} />
                        <span className="xratu-settings-row-main">
                            <strong dir="ltr">{item.name}</strong>
                            <span className="desktop-market-source"><bdi dir="ltr">{item.source}</bdi>
                                {item.isOfficial && <BadgeCheck size={13} aria-label={l.marketOfficial} />}
                            </span>
                        </span>
                        {item.weeklyInstalls && item.weeklyInstalls.length > 1 && <History data={item.weeklyInstalls} label={l.marketHistory} />}
                        {local && <span className="desktop-eco-pill is-accent" title={l.marketInstalled}><Check size={12} aria-label={l.marketInstalled} /></span>}
                        <span className="desktop-market-count" title={item.installs.toLocaleString(language) + ' ' + l.marketInstalls}>
                            <Download size={12} />{number.format(item.installs)}
                        </span>
                        <span className="desktop-market-review">{supported ? <ChevronRight className={language === 'fa' ? 'rtl-flip' : ''} size={15} aria-label={l.marketReview} /> : <ArrowUpRight size={14} aria-label={l.marketOpen} />}</span>
                    </button>;
                })}
            </div>}
            {loading ? <p className="settings-status" role="status">{l.marketLoading}</p>
                : error ? <>{status}<button className="settings-ghost-action" onClick={() => setRevision(r => r + 1)}>{l.refresh}</button></>
                : query.length === 1 ? <p className="settings-status" role="status">{l.marketShort}</p>
                : !entries.length ? <SettingsEmptyState title={l.skillsEmpty} action={query ? l.clearSearch : l.refresh}
                    onAction={() => query ? changeQuery('') : setRevision(r => r + 1)} />
                : more && <button className="settings-ghost-action" onClick={() => setPage(current => current + 1)}>{l.marketMore}</button>}
        </>}
    </section>;
}
