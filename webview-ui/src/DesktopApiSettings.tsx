import { Check, Copy, KeyRound, Plus, Shield, Trash2, Webhook, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    defaultExternalApiConfig,
    type ApiModeLimit,
    type ApiScope,
    type ExternalApiConfig,
    type ExternalApiStatus,
} from '../../desktop/shared/api-contracts';
import type { Locale } from '../../desktop/shared/contracts';
import { strings } from '../../desktop/shared/strings';
import { InfoTip, SettingsRow, SettingsSegmented, SettingsSwitch } from './components/SettingsControls';

const ALL_SCOPES: readonly ApiScope[] = ['mcp', 'read', 'operate', 'admin'];

export function DesktopApiSettings({
    language,
    onSavedToast,
}: {
    language: Locale;
    onSavedToast?: () => void;
}) {
    const labels = strings[language];
    const [config, setConfig] = useState<ExternalApiConfig>(defaultExternalApiConfig);
    const [state, setState] = useState<ExternalApiStatus | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [portInput, setPortInput] = useState('0');
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    const [tokenLabel, setTokenLabel] = useState('');
    const [tokenScopes, setTokenScopes] = useState<ApiScope[]>(['mcp', 'read', 'operate']);
    const [tokenMode, setTokenMode] = useState<ApiModeLimit>('ask');
    const [freshToken, setFreshToken] = useState<{ id: string; secret: string } | null>(null);
    const [snippetTab, setSnippetTab] = useState<'mcp-stdio' | 'mcp-http' | 'sdk' | 'cli'>('mcp-stdio');

    const modeOptions = useMemo<Array<{ value: ApiModeLimit; label: string }>>(() => [
        { value: 'plan', label: labels.apiModePlan },
        { value: 'ask', label: labels.apiModeAsk },
        { value: 'auto-edit', label: labels.apiModeAutoEdit },
        { value: 'full', label: labels.apiModeFull },
    ], [labels]);

    const formatMode = useCallback((mode: ApiModeLimit): string => {
        if (mode === 'plan') return labels.apiModePlan;
        if (mode === 'ask') return labels.apiModeAsk;
        if (mode === 'auto-edit' || mode === 'auto') return labels.apiModeAutoEdit;
        return labels.apiModeFull;
    }, [labels]);

    const load = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.getExternalApiState();
            if (reply.status === 'externalApiState') {
                setConfig(reply.config);
                setState(reply.state);
                setPortInput(String(reply.config.port));
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    }, [labels]);

    useEffect(() => {
        void load();
        return window.workspace.onServiceEvent((event) => {
            if (event.type === 'snapshotChanged') {
                void load();
            }
        });
    }, [load]);

    const saveConfig = async (patch: Partial<ExternalApiConfig>) => {
        const next: ExternalApiConfig = { ...config, ...patch };
        setBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.saveExternalApiConfig(next);
            if (reply.status === 'externalApiState') {
                setConfig(reply.config);
                setState(reply.state);
                setPortInput(String(reply.config.port));
                onSavedToast?.();
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    const commitPort = () => {
        const parsed = Number.parseInt(portInput.trim() || '0', 10);
        if (!Number.isInteger(parsed) || (parsed !== 0 && (parsed < 1024 || parsed > 65535))) {
            setError(labels.apiPortInvalid);
            setPortInput(String(config.port));
            return;
        }
        setError(null);
        if (parsed !== config.port) {
            void saveConfig({ port: parsed });
        }
    };

    const copyText = (key: string, value: string) => {
        void window.workspace.copyToClipboard(value).then((ok) => {
            if (!ok) return;
            setCopiedKey(key);
            setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
        });
    };

    const toggleScope = (scope: ApiScope) => {
        setTokenScopes((prev) => {
            if (prev.includes(scope)) {
                return prev.length > 1 ? prev.filter((s) => s !== scope) : prev;
            }
            return [...prev, scope];
        });
    };

    const handleCreateToken = async () => {
        const label = tokenLabel.trim();
        if (!label || tokenScopes.length === 0) return;
        setBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.createApiToken({
                label,
                scopes: tokenScopes,
                modeLimit: tokenMode,
            });
            if (reply.status === 'apiTokenCreated') {
                setFreshToken({ id: reply.info.id, secret: reply.token });
                setState(reply.state);
                setTokenLabel('');
                onSavedToast?.();
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    const handleRevokeToken = async (tokenId: string) => {
        setBusy(true);
        setError(null);
        try {
            const reply = await window.workspace.revokeApiToken(tokenId);
            if (reply.status === 'externalApiState') {
                setState(reply.state);
                setFreshToken((cur) => (cur?.id === tokenId ? null : cur));
                onSavedToast?.();
            } else if (reply.status === 'error') {
                setError(reply.detail ?? labels[reply.code]);
            }
        } catch {
            setError(labels.serviceUnavailable);
        } finally {
            setBusy(false);
        }
    };

    const mcpUrl = state?.mcpUrl ?? 'http://127.0.0.1:<port>/mcp';
    const mcpStdioSnippet = JSON.stringify({
        mcpServers: {
            xratu: {
                command: 'xratu',
                args: ['mcp-stdio'],
            },
        },
    }, null, 2);

    // Never embed a raw secret into copyable config snippets.
    const mcpHttpSnippet = JSON.stringify({
        mcpServers: {
            xratu: {
                url: mcpUrl,
                headers: {
                    Authorization: 'Bearer ${XRATU_TOKEN}',
                },
            },
        },
    }, null, 2);

    const sdkSnippet = `import { XratuClient } from '@xratu/sdk';

const xratu = await XratuClient.connect();
const result = await xratu.ask('Summarize git diff', {
  projectPath: '.',
  mode: 'plan',
  onDelta: (chunk) => process.stdout.write(chunk),
});`;

    const cliSnippet = `# Check live status
xratu status

# Run a task with streaming output (exit code 2 = waiting for approval)
xratu run "Summarize git diff" --project . --mode plan

# Bridge Xratu MCP over stdio (auto-discovers port & local secret)
xratu mcp-stdio`;

    const activeSnippet = snippetTab === 'mcp-stdio'
        ? mcpStdioSnippet
        : snippetTab === 'mcp-http'
            ? mcpHttpSnippet
            : snippetTab === 'sdk'
                ? sdkSnippet
                : cliSnippet;

    return (
        <section className="settings-page preferences-page">
            <div className="settings-scroll xratu-settings-top" aria-busy={busy}>
                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Webhook size={14} aria-hidden="true" />
                            <h3>{labels.apiSectionTitle}</h3>
                            <InfoTip text={labels.apiSectionHelp} label={labels.apiSectionTitle} />
                        </span>
                        <span className={`desktop-eco-status ${state?.running ? 'is-connected' : 'is-disabled'}`}>
                            {state?.running ? labels.apiStatusRunning : labels.apiStatusStopped}
                        </span>
                    </div>
                    <div className="xratu-settings-card">
                        <SettingsRow
                            title={labels.apiEnableTitle}
                            info={labels.apiEnableHelp}
                            control={(
                                <SettingsSwitch
                                    checked={config.enabled}
                                    disabled={busy}
                                    label={labels.apiEnableTitle}
                                    onChange={(enabled) => void saveConfig({ enabled })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.apiLocalAutoAuthTitle}
                            info={labels.apiLocalAutoAuthHelp}
                            control={(
                                <SettingsSwitch
                                    checked={config.allowLocalAutoAuth}
                                    disabled={busy}
                                    label={labels.apiLocalAutoAuthTitle}
                                    onChange={(allowLocalAutoAuth) => void saveConfig({ allowLocalAutoAuth })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.apiDefaultModeLimitTitle}
                            info={labels.apiDefaultModeLimitHelp}
                            control={(
                                <SettingsSegmented<ApiModeLimit>
                                    value={config.defaultModeLimit === 'auto' ? 'auto-edit' : config.defaultModeLimit}
                                    options={modeOptions}
                                    disabled={busy}
                                    label={labels.apiDefaultModeLimitTitle}
                                    onChange={(defaultModeLimit) => void saveConfig({ defaultModeLimit })}
                                />
                            )}
                        />
                        <SettingsRow
                            title={labels.apiPortTitle}
                            info={labels.apiPortHelp}
                            control={(
                                <input
                                    type="number"
                                    min={0}
                                    max={65535}
                                    dir="ltr"
                                    placeholder={labels.apiPortAuto}
                                    className="desktop-api-port-input"
                                    value={portInput}
                                    disabled={busy}
                                    aria-label={labels.apiPortTitle}
                                    onChange={(e) => setPortInput(e.target.value)}
                                    onBlur={commitPort}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') commitPort();
                                    }}
                                />
                            )}
                        />
                        {state?.running && state.origin && (
                            <div className="desktop-api-endpoints-block">
                                <div className="desktop-api-subhead">{labels.apiEndpointsTitle}</div>
                                <ul className="xratu-card-list desktop-api-endpoints-list">
                                    {([
                                        ['mcp', 'MCP', state.mcpUrl],
                                        ['rpc', 'RPC', state.rpcUrl],
                                        ['sse', 'SSE', state.sseUrl],
                                    ] as const).map(([key, tag, url]) => url ? (
                                        <li key={key} className="xratu-settings-row desktop-api-endpoint-row">
                                            <div className="xratu-settings-row-main desktop-api-endpoint-main">
                                                <span className="desktop-eco-pill desktop-api-endpoint-tag" dir="ltr">{tag}</span>
                                                <code dir="ltr" className="desktop-api-endpoint-code" title={url}>
                                                    {url}
                                                </code>
                                            </div>
                                            <div className="xratu-settings-row-control">
                                                <button
                                                    type="button"
                                                    className="ghost-btn small"
                                                    aria-label={`${labels.copy} ${tag}`}
                                                    title={copiedKey === key ? labels.apiCopied : labels.copy}
                                                    onClick={() => copyText(key, url)}
                                                >
                                                    {copiedKey === key ? <Check size={13} /> : <Copy size={13} />}
                                                </button>
                                            </div>
                                        </li>
                                    ) : null)}
                                </ul>
                            </div>
                        )}
                        {(error || state?.error) && (
                            <div className="xratu-card-pad desktop-api-error-row">
                                <p className="settings-status error" role="alert">{error || state?.error}</p>
                            </div>
                        )}
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <KeyRound size={14} aria-hidden="true" />
                            <h3>{labels.apiTokensTitle}</h3>
                            <InfoTip text={labels.apiTokensHelp} label={labels.apiTokensTitle} />
                        </span>
                    </div>
                    <div className="xratu-settings-card">
                        {freshToken && (
                            <div className="desktop-api-fresh-token">
                                <div className="desktop-api-fresh-head">
                                    <span className="desktop-api-fresh-title">{labels.apiTokenCreatedNotice}</span>
                                    <div className="desktop-api-fresh-actions">
                                        <button
                                            type="button"
                                            className="settings-ghost-action"
                                            onClick={() => copyText('freshToken', freshToken.secret)}
                                        >
                                            {copiedKey === 'freshToken' ? <Check size={12} /> : <Copy size={12} />}
                                            <span>{copiedKey === 'freshToken' ? labels.apiCopied : labels.copy}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="ghost-btn small"
                                            aria-label={labels.apiDismiss}
                                            title={labels.apiDismiss}
                                            onClick={() => setFreshToken(null)}
                                        >
                                            <X size={13} />
                                        </button>
                                    </div>
                                </div>
                                <code dir="ltr" className="desktop-api-fresh-code">{freshToken.secret}</code>
                            </div>
                        )}

                        {Boolean(state?.tokens.length) && (
                            <ul className="xratu-card-list">
                                {state!.tokens.map((tok) => (
                                    <li key={tok.id} className="xratu-settings-row">
                                        <div className="xratu-settings-row-main">
                                            <div className="desktop-eco-row-head">
                                                <strong dir="auto">{tok.label}</strong>
                                                <code className="desktop-eco-pill" dir="ltr">{tok.prefix}…</code>
                                                <span className="desktop-eco-pill">{formatMode(tok.modeLimit)}</span>
                                            </div>
                                            <div className="desktop-api-token-scopes" dir="ltr">
                                                {tok.scopes.map((scope) => (
                                                    <span key={scope} className="desktop-eco-tool-chip">{scope}</span>
                                                ))}
                                            </div>
                                        </div>
                                        <div className="xratu-settings-row-control">
                                            <button
                                                type="button"
                                                className="settings-ghost-action is-danger"
                                                disabled={busy}
                                                onClick={() => void handleRevokeToken(tok.id)}
                                            >
                                                <Trash2 size={12} />
                                                <span>{labels.apiTokenRevoke}</span>
                                            </button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        )}

                        <form
                            className={`desktop-api-token-composer${(state?.tokens.length || freshToken) ? ' has-top-divider' : ''}`}
                            onSubmit={(e) => {
                                e.preventDefault();
                                void handleCreateToken();
                            }}
                        >
                            <div className="xratu-perm-add-bar desktop-api-token-bar">
                                <input
                                    type="text"
                                    aria-label={labels.apiTokenLabelPlaceholder}
                                    placeholder={labels.apiTokenLabelPlaceholder}
                                    value={tokenLabel}
                                    disabled={busy}
                                    onChange={(e) => setTokenLabel(e.target.value)}
                                />
                                <button
                                    type="submit"
                                    className="settings-primary-action"
                                    disabled={busy || !tokenLabel.trim()}
                                >
                                    <Plus size={13} />
                                    <span>{labels.apiTokenCreate}</span>
                                </button>
                            </div>
                            <div className="desktop-api-token-options">
                                <div className="desktop-api-token-option-group">
                                    <span className="desktop-api-meta-label">{labels.apiTokenScopesLabel}</span>
                                    <div className="desktop-api-scope-list">
                                        {ALL_SCOPES.map((scope) => {
                                            const active = tokenScopes.includes(scope);
                                            return (
                                                <button
                                                    key={scope}
                                                    type="button"
                                                    aria-pressed={active}
                                                    className={`desktop-eco-chip${active ? ' active' : ''}`}
                                                    disabled={busy}
                                                    onClick={() => toggleScope(scope)}
                                                >
                                                    <span dir="ltr">{scope}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                                <div className="desktop-api-token-option-group">
                                    <span className="desktop-api-meta-label">{labels.apiTokenModeLabel}</span>
                                    <SettingsSegmented<ApiModeLimit>
                                        value={tokenMode === 'auto' ? 'auto-edit' : tokenMode}
                                        options={modeOptions}
                                        disabled={busy}
                                        label={labels.apiTokenModeLabel}
                                        onChange={setTokenMode}
                                    />
                                </div>
                            </div>
                        </form>
                    </div>
                </section>

                <section className="settings-card preference-section">
                    <div className="settings-section-head">
                        <span className="desktop-section-title-icon">
                            <Shield size={14} aria-hidden="true" />
                            <h3>{labels.apiSnippetsTitle}</h3>
                            <InfoTip text={labels.apiSnippetsHelp} label={labels.apiSnippetsTitle} />
                        </span>
                    </div>
                    <div className="xratu-settings-card">
                        <div className="xratu-card-action-head desktop-api-snippet-head">
                            <SettingsSegmented<'mcp-stdio' | 'mcp-http' | 'sdk' | 'cli'>
                                value={snippetTab}
                                options={[
                                    { value: 'mcp-stdio', label: labels.apiSnippetMcpStdio },
                                    { value: 'mcp-http', label: labels.apiSnippetMcpHttp },
                                    { value: 'sdk', label: labels.apiSnippetSdk },
                                    { value: 'cli', label: labels.apiSnippetCli },
                                ]}
                                label={labels.apiSnippetsTitle}
                                onChange={setSnippetTab}
                            />
                            <button
                                type="button"
                                className="settings-ghost-action"
                                onClick={() => copyText('snippet', activeSnippet)}
                            >
                                {copiedKey === 'snippet' ? <Check size={12} /> : <Copy size={12} />}
                                <span>{copiedKey === 'snippet' ? labels.apiCopied : labels.copy}</span>
                            </button>
                        </div>
                        <div className="desktop-api-snippet-body">
                            <pre dir="ltr" className="desktop-api-snippet-pre">
                                <code>{activeSnippet}</code>
                            </pre>
                        </div>
                    </div>
                </section>
            </div>
        </section>
    );
}
