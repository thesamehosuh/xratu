import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { setLocale } from '../src/i18n';
import { QuestionCard, ProposedPlanCard } from '../src/components/QuestionCard';
import { CliQuotaBars, formatExactDuration } from '../src/components/CliQuotaBars';
import { MessageItem } from '../src/components/MessageItem';
import { UsagePage } from '../src/components/UsagePage';
import { ApprovalCard } from '../src/components/ApprovalCard';
import { InputBar } from '../src/components/InputBar';
import { DesktopActivityIsland } from '../src/DesktopActivityIsland';
import { DesktopAgentGroup } from '../src/DesktopAgentGroup';
import { SubagentAvatarCircles } from '../src/components/SubagentAvatarCircles';
import { XratuMotionRoot } from '../src/components/motion/primitives';
import { formatDesktopError } from '../src/desktopConnections';
import { joinProxyUrl, splitProxyUrl } from '../src/DesktopNetworkSettings';
import { resolveWorkingDiffScopes, workingFileKey } from '../src/DesktopSurfacePanel';
import { estimateTerminalDimensions } from '../src/DesktopTerminalDrawer';
import { withExpandedEscapeBridge } from '../src/components/DesktopHtmlRenderFrame';
import { strings } from '../../desktop/shared/strings';
import { ProviderIcon } from '../src/components/ProviderIcon';
import { usageProviderIdentity } from '../../packages/engine/src/providerIdentity';
import { ComposerProxyPill, resolveProxyPopoverSections } from '../src/components/ComposerProxyPill';
import { formatProxyRouteLabel } from '../src/components/ProxyRoutePicker';
import { AppUpdateButton, AppUpdateInlineAction, collectReleaseNotes, extractChangelogSummary, formatUpdatePercent, shouldShowUpdatePopover, updateButtonTooltip } from '../src/components/AppUpdateButton';
import type { AppUpdateState } from '../../desktop/shared/updater-contracts';
import { applyProxyModeRouteFallback, defaultBuiltinProxyConfig, normalizeBuiltinProxyConfig, type BuiltInProxyStatus } from '../../desktop/shared/network';

test('Native usage provider IDs and legacy hosts render bundled logos', () => {
    const cases: Array<[string, string, string]> = [
        ['codex', 'codex', 'Codex'],
        ['opencode', 'opencode', 'OpenCode'],
        ['claude', 'claude', 'Claude Code'],
        ['antigravity', 'antigravity', 'Antigravity'],
        ['cli://codex', 'codex', 'Codex'],
        ['cli://opencode', 'opencode', 'OpenCode'],
        ['https://api.openai.com/v1', 'openai', 'OpenAI'],
    ];
    const renderedById = new Map<string, string>();
    for (const [host, expectedId, expectedLabel] of cases) {
        const identity = usageProviderIdentity(host);
        assert.equal(identity.id, expectedId, `Expected provider id for ${host}`);
        assert.equal(identity.label, expectedLabel, `Expected provider label for ${host}`);
        const html = renderToString(createElement(ProviderIcon, { id: identity.id, label: identity.label }));
        assert.match(html, /provider-brand-logo/);
        assert.doesNotMatch(html, /provider-brand-initials/);
        const prev = renderedById.get(expectedId);
        if (prev) assert.equal(html, prev);
        else renderedById.set(expectedId, html);
    }
    assert.equal(new Set(renderedById.values()).size, renderedById.size, 'Distinct providers must render distinct icon assets');
});

test('AppUpdateButton transitions across scanning, update, circular progress, and restart states without a modal', () => {
    const base: AppUpdateState = {
        currentVersion: '0.1.0',
        phase: 'idle',
        downloadedBytes: 0,
    };

    const checkingHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: { ...base, phase: 'checking' },
        onAction: () => undefined,
    }));
    assert.match(checkingHtml, /xratu-update-spin/);
    assert.match(checkingHtml, /xratu-update-ring is-indeterminate/);

    const availableState: AppUpdateState = {
        ...base,
        phase: 'available',
        latestVersion: '0.1.2',
        tag: 'v0.1.2',
        notes: '**v0.1.2** · 2 changes\n\n### Fixes\n- Fixed AppImage relaunch.\n\n<details>\n<summary>Full changelog</summary>\nraw\n</details>',
    };
    const availableHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: availableState,
        onAction: () => undefined,
    }));
    assert.match(availableHtml, /is-available/);
    assert.match(availableHtml, /Update to v0\.1\.2/);

    const downloadingState: AppUpdateState = {
        ...availableState,
        phase: 'downloading',
        downloadedBytes: 50,
        totalBytes: 100,
    };
    assert.equal(formatUpdatePercent(downloadingState), 50);
    const downloadingHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: downloadingState,
        onAction: () => undefined,
    }));
    assert.match(downloadingHtml, /xratu-update-ring-arc/);
    assert.doesNotMatch(downloadingHtml, /xratu-update-ring is-indeterminate/);
    assert.match(updateButtonTooltip(downloadingState, 'en'), /50%/);
    assert.match(updateButtonTooltip(downloadingState, 'en'), /click to pause/i);

    const retryingState: AppUpdateState = {
        ...downloadingState,
        retryAttempt: 2,
        maxRetries: 6,
    };
    assert.match(updateButtonTooltip(retryingState, 'en'), /Reconnecting v0\.1\.2 \(50%, attempt 2\/6\)/);
    assert.match(updateButtonTooltip(retryingState, 'fa'), /v0\.1\.2/);

    const pausedState: AppUpdateState = {
        ...availableState,
        phase: 'paused',
        downloadedBytes: 50,
        totalBytes: 100,
    };
    const pausedHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: pausedState,
        onAction: () => undefined,
    }));
    assert.match(pausedHtml, /is-paused/);
    assert.match(pausedHtml, /xratu-update-ring is-paused/);
    assert.match(updateButtonTooltip(pausedState, 'en'), /Paused v0\.1\.2 \(50%\) - click to resume/);
    assert.match(updateButtonTooltip(pausedState, 'fa'), /برای ادامه کلیک کن/);
    assert.equal(shouldShowUpdatePopover(pausedState), true);

    const pausedInlineHtml = renderToString(createElement(AppUpdateInlineAction, {
        language: 'en',
        state: pausedState,
        onAction: () => undefined,
    }));
    assert.match(pausedInlineHtml, /Resume download \(50%\)/);

    const interruptedErrorState: AppUpdateState = {
        ...availableState,
        phase: 'error',
        errorCode: 'downloadFailed',
        downloadedBytes: 50,
        totalBytes: 100,
        error: 'Connection dropped',
    };
    assert.match(updateButtonTooltip(interruptedErrorState, 'en'), /50% - click to resume/);
    const interruptedHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: interruptedErrorState,
        onAction: () => undefined,
    }));
    assert.match(interruptedHtml, /xratu-update-ring is-error/);

    const readyState: AppUpdateState = {
        ...availableState,
        phase: 'ready',
        downloadedBytes: 100,
        totalBytes: 100,
        verified: true,
        canAutoInstall: true,
    };
    const readyHtml = renderToString(createElement(AppUpdateButton, {
        language: 'fa',
        state: readyState,
        onAction: () => undefined,
    }));
    assert.match(readyHtml, /is-ready/);
    assert.match(readyHtml, /xratu-update-ring is-ready/);
    assert.match(updateButtonTooltip(readyState, 'fa'), /v0\.1\.2/);

    const trimmed = extractChangelogSummary(availableState.notes);
    assert.match(trimmed, /Fixed AppImage relaunch/);
    assert.doesNotMatch(trimmed, /<details>/);

    // Skipped versions render newest-first with their version headings and trimmed summaries.
    const skippedReleaseNotes = collectReleaseNotes({
        ...availableState,
        latestVersion: '0.3.0',
        tag: 'v0.3.0',
        releaseNotes: [
            {
                version: '0.3.0',
                tag: 'v0.3.0',
                releaseUrl: 'https://example.test/v0.3.0',
                notes: '**v0.3.0** · 1 change\n\n### Fixes\n- Latest fix.\n\n<details><summary>Full</summary>raw</details>',
            },
            {
                version: '0.2.0',
                tag: 'v0.2.0',
                releaseUrl: 'https://example.test/v0.2.0',
                notes: '**v0.2.0** · Skipped middle release.',
            },
        ],
    });
    assert.deepEqual(skippedReleaseNotes.map((entry) => entry.version), ['0.3.0', '0.2.0']);
    assert.equal(skippedReleaseNotes[0].summary, '1 change\n\n### Fixes\n- Latest fix.');
    assert.equal(skippedReleaseNotes[1].summary, 'Skipped middle release.');
    assert.doesNotMatch(skippedReleaseNotes[0].summary, /<details>/);
    // Single-note feeds still fall back to the latest manifest notes.
    assert.deepEqual(collectReleaseNotes(availableState).map((entry) => entry.version), ['0.1.2']);

    // Hover changelog popover is enabled only when an update or error exists, never on up-to-date/idle/checking.
    const upToDateState: AppUpdateState = { ...availableState, currentVersion: '0.1.2', phase: 'up-to-date' };
    const errorState: AppUpdateState = { ...base, phase: 'error', error: 'Network error' };
    assert.equal(shouldShowUpdatePopover(base), false);
    assert.equal(shouldShowUpdatePopover({ ...base, phase: 'checking', notes: availableState.notes }), false);
    assert.equal(shouldShowUpdatePopover(upToDateState), false);
    assert.equal(shouldShowUpdatePopover(availableState), true);
    assert.equal(shouldShowUpdatePopover(downloadingState), true);
    assert.equal(shouldShowUpdatePopover(readyState), true);
    assert.equal(shouldShowUpdatePopover(errorState), true);

    const upToDateHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: upToDateState,
        onAction: () => undefined,
    }));
    const errorHtml = renderToString(createElement(AppUpdateButton, {
        language: 'en',
        state: errorState,
        onAction: () => undefined,
    }));
    assert.doesNotMatch(checkingHtml, /aria-haspopup="dialog"/);
    assert.doesNotMatch(upToDateHtml, /aria-haspopup="dialog"/);
    assert.match(availableHtml, /aria-haspopup="dialog"/);
    assert.match(downloadingHtml, /aria-haspopup="dialog"/);
    assert.match(readyHtml, /aria-haspopup="dialog"/);
    assert.match(errorHtml, /aria-haspopup="dialog"/);
});

test('Missing selected proxy nodes show a localized recovery label instead of internal IDs', () => {
    const builtinConfig = normalizeBuiltinProxyConfig(defaultBuiltinProxyConfig);
    const proxyStatus: BuiltInProxyStatus = {
        coreState: 'running', coreVersion: null, corePath: null, coreError: null,
        pendingReload: false, ports: { mux: null, browser: null, terminal: null },
        mode: 'builtin', offline: false, systemProxyDetected: null,
        activeNodeId: null, activeNodeName: null, opencodeNodeId: null, opencodeNodeName: null,
        subsystemDefaults: builtinConfig.subsystemDefaults, builtinConfig,
        subscriptions: [], nodes: [], hunt: null,
    };
    for (const language of ['en', 'fa'] as const) {
        for (const isOpenCodeFree of [false, true]) {
            const html = renderToString(createElement(ComposerProxyPill, {
                language, proxyStatus, threadRoute: 'node:xr-n-internal-missing', projectId: 'project',
                offline: false, isOpenCodeFree, onOpenNetworkSettings: () => undefined,
            }));
            assert.match(html, new RegExp(strings[language].proxyPinnedNodeUnavailable));
            assert.doesNotMatch(html, /xr-n-internal-missing/);
        }
    }
});

test('Disabling built-in Mihomo falls stale composer routes back to Direct', () => {
    const builtinConfig = normalizeBuiltinProxyConfig(defaultBuiltinProxyConfig);
    const disabledStatus: BuiltInProxyStatus = {
        coreState: 'stopped', coreVersion: null, corePath: null, coreError: null,
        pendingReload: false, ports: { mux: null, browser: null, terminal: null },
        mode: 'off', offline: false, systemProxyDetected: null,
        activeNodeId: null, activeNodeName: null, opencodeNodeId: null, opencodeNodeName: null,
        subsystemDefaults: builtinConfig.subsystemDefaults, builtinConfig,
        subscriptions: [], nodes: [], hunt: null,
    };
    for (const language of ['en', 'fa'] as const) {
        for (const threadRoute of ['opencode-smart', 'fastest', 'node:xr-n-internal-missing'] as const) {
            const html = renderToString(createElement(ComposerProxyPill, {
                language, proxyStatus: disabledStatus, threadRoute, projectId: 'project',
                offline: false, isOpenCodeFree: true, onOpenNetworkSettings: () => undefined,
            }));
            assert.match(html, new RegExp(strings[language].proxyRouteDirect.replace(/[()]/g, '\\$&')));
            assert.doesNotMatch(html, new RegExp(strings[language].proxyRouteOpenCodeSmart));
            assert.doesNotMatch(html, /xr-n-internal-missing/);
            assert.equal(formatProxyRouteLabel(threadRoute, language, disabledStatus).label, strings[language].proxyRouteDirect);
        }
    }
    assert.equal(applyProxyModeRouteFallback('opencode-smart', 'off'), 'direct');
    assert.equal(applyProxyModeRouteFallback('fastest', 'auto'), 'direct');
    assert.equal(applyProxyModeRouteFallback('node:xr-n-test', 'custom'), 'direct');
    assert.equal(applyProxyModeRouteFallback('auto', 'off'), 'direct');
    assert.equal(applyProxyModeRouteFallback('fastest', 'builtin'), 'fastest');
});

test('Engine-only composer proxy popover keeps the promo card and hides presets and footer controls', () => {
    assert.deepEqual(
        resolveProxyPopoverSections({ offline: false, builtinModeActive: false, isOpenCodeFree: true, enabledNodeCount: 2 }),
        { showOpenCodeEnginePromo: true, showImportPromo: false, engineOnly: true },
    );
    assert.deepEqual(
        resolveProxyPopoverSections({ offline: false, builtinModeActive: false, isOpenCodeFree: true, enabledNodeCount: 0 }),
        { showOpenCodeEnginePromo: false, showImportPromo: true, engineOnly: true },
    );
    assert.deepEqual(
        resolveProxyPopoverSections({ offline: false, builtinModeActive: false, externalProxyModeActive: true, isOpenCodeFree: false, enabledNodeCount: 0 }),
        { showOpenCodeEnginePromo: false, showImportPromo: true, engineOnly: false },
    );
    assert.deepEqual(
        resolveProxyPopoverSections({ offline: false, builtinModeActive: true, isOpenCodeFree: true, enabledNodeCount: 2 }),
        { showOpenCodeEnginePromo: false, showImportPromo: false, engineOnly: false },
    );
    assert.deepEqual(
        resolveProxyPopoverSections({ offline: true, builtinModeActive: false, isOpenCodeFree: true, enabledNodeCount: 2 }),
        { showOpenCodeEnginePromo: false, showImportPromo: false, engineOnly: false },
    );

    const offStatus: BuiltInProxyStatus = {
        coreState: 'stopped', coreVersion: null, corePath: null, coreError: null,
        pendingReload: false, ports: { mux: null, browser: null, terminal: null },
        mode: 'off', offline: false, systemProxyDetected: null,
        activeNodeId: null, activeNodeName: null, opencodeNodeId: null, opencodeNodeName: null,
        subsystemDefaults: defaultBuiltinProxyConfig.subsystemDefaults,
        builtinConfig: defaultBuiltinProxyConfig,
        subscriptions: [], nodes: [], hunt: null,
    };
    const promoOnly = renderToString(createElement(ComposerProxyPill, {
        language: 'en', proxyStatus: offStatus, threadRoute: 'inherit', projectId: 'project',
        offline: false, defaultOpen: true, onOpenNetworkSettings: () => undefined,
    }));
    assert.match(promoOnly, /xratu-proxy-popover[^"]*is-engine-only/);
    assert.match(promoOnly, /xratu-proxy-pop-promo/);
    assert.doesNotMatch(promoOnly, /xratu-proxy-pop-quick/);
    assert.doesNotMatch(promoOnly, /xratu-proxy-pop-actions/);

    const externalStatus: BuiltInProxyStatus = { ...offStatus, mode: 'auto' };
    const external = renderToString(createElement(ComposerProxyPill, {
        language: 'en', proxyStatus: externalStatus, threadRoute: 'inherit', projectId: 'project',
        offline: false, defaultOpen: true, onOpenNetworkSettings: () => undefined,
    }));
    assert.match(external, /xratu-proxy-pop-promo/);
    assert.match(external, /xratu-proxy-pop-quick/);
    assert.match(external, /xratu-proxy-pop-actions/);
    assert.doesNotMatch(external, /xratu-proxy-popover[^"]*is-engine-only/);
});

test('QuestionCard renders multi-question CLI input batch in EN and FA', () => {
    const batch = {
        questionId: 'q-batch-1',
        engineId: 'codex' as const,
        questions: [
            {
                id: 'db',
                header: 'Database',
                question: 'Which database should we target?',
                options: [
                    { label: 'PostgreSQL', description: 'Production relational DB', recommended: true },
                    { label: 'SQLite', description: 'Embedded local file' },
                ],
                allowOther: true,
            },
            {
                id: 'features',
                header: 'Features',
                question: 'Select optional modules',
                options: [
                    { label: 'Auth' },
                    { label: 'Metrics' },
                ],
                multiSelect: true,
            },
        ],
    };

    setLocale('en');
    const enHtml = renderToString(createElement(QuestionCard, {
        batch,
        language: 'en',
        onSubmit: () => undefined,
        onCancel: () => undefined,
    }));
    assert.match(enHtml, /Which database should we target\?/);
    assert.match(enHtml, /PostgreSQL/);
    assert.match(enHtml, /SQLite/);
    assert.match(enHtml, /Recommended/);
    assert.match(enHtml, /1.*2/);

    setLocale('fa');
    const faHtml = renderToString(createElement(QuestionCard, {
        batch,
        language: 'fa',
        onSubmit: () => undefined,
        onCancel: () => undefined,
    }));
    assert.match(faHtml, /پیشنهادی/);
    assert.match(faHtml, /رد کردن/);
    setLocale('en');
});

test('ProposedPlanCard renders plan markdown and Approve/Revise actions in EN and FA', () => {
    const plan = {
        markdown: '## Rollout\n\n1. Add persistent RPC\n2. Wire Tab suggestions',
        updatedAt: Date.now(),
    };

    setLocale('en');
    const enHtml = renderToString(createElement(ProposedPlanCard, {
        plan,
        language: 'en',
        onApproveBuild: () => undefined,
        onRevise: () => undefined,
    }));
    assert.match(enHtml, /Proposed plan/);
    assert.match(enHtml, /Approve &amp; build/);
    assert.match(enHtml, /Revise plan/);
    assert.match(enHtml, /Add persistent RPC/);

    setLocale('fa');
    const faHtml = renderToString(createElement(ProposedPlanCard, {
        plan,
        language: 'fa',
        onApproveBuild: () => undefined,
        onRevise: () => undefined,
    }));
    assert.match(faHtml, /برنامه پیشنهادی/);
    assert.match(faHtml, /تایید و اجرا/);
    setLocale('en');
});

test('CliQuotaBars renders remaining quota, pace tick line, and severity tones in EN and FA', () => {
    const quota = {
        checkedAt: Date.now(),
        plan: 'Max',
        accountEmail: 'dev@example.com',
        windows: [
            { id: 'w5h', kind: 'session' as const, label: '5h session', usedPercent: 42, resetsAt: new Date(Date.now() + 180 * 60_000).toISOString(), windowDurationMins: 300 },
            { id: 'w7d', kind: 'weekly' as const, label: 'Weekly', usedPercent: 93, resetsAt: new Date(Date.now() + 4 * 24 * 60 * 60_000).toISOString(), windowDurationMins: 10_080 },
        ],
    };

    setLocale('en');
    const full = renderToString(createElement(CliQuotaBars, { quota, language: 'en' }));
    assert.match(full, /5h session/);
    assert.match(full, /58% left/);
    assert.match(full, /7% left/);
    assert.match(full, /xratu-quota-pace-tick/);
    assert.match(full, /The line is where even spending would be\./);
    assert.match(full, /tone-ok/);
    assert.match(full, /tone-danger/);

    const compact = renderToString(createElement(CliQuotaBars, { quota, language: 'en', compact: true }));
    assert.match(compact, /xratu-quota-list is-compact/);
    assert.match(compact, /58% left/);

    setLocale('fa');
    const faFull = renderToString(createElement(CliQuotaBars, {
        quota: {
            ...quota,
            windows: [{ id: 'w5h', kind: 'session' as const, label: '5h session', usedPercent: 75, resetsAt: new Date(Date.now() + (3 * 60 + 57) * 60_000).toISOString(), windowDurationMins: 300 }],
        },
        language: 'fa',
    }));
    assert.match(faFull, /tone-warn/);
    assert.match(faFull, /ریست تا/);
    assert.match(faFull, /xratu-quota-pace-tick/);
    assert.equal(formatExactDuration((3 * 60 + 57) * 60_000, 'en'), '3h 57m');
    assert.equal(formatExactDuration((3 * 60 + 57) * 60_000, 'fa'), '3 ساعت و 57 دقیقه');
    setLocale('en');
});

test('Native DecisionCard renders multi-question CLI batch and UsagePage includes Limits tab', () => {
    setLocale('en');
    const decisionHtml = renderToString(createElement(MessageItem, {
        message: {
            id: 'a-live',
            role: 'assistant',
            text: 'Confirm before proceeding:',
            steps: [],
            status: 'streaming',
            createdAt: 1,
            decisions: [{
                decision_id: 'q-native-1',
                header: 'Codex',
                question: 'Which backend?',
                options: [{ label: 'PostgreSQL', recommended: true }, { label: 'SQLite' }],
                batch: [
                    { id: 'db', header: 'Database', question: 'Which backend?', options: [{ label: 'PostgreSQL', recommended: true }, { label: 'SQLite' }] },
                    { id: 'checks', header: 'Checks', question: 'Run rollback check?', options: [{ label: 'Yes' }, { label: 'No' }] },
                ],
            }],
        },
    }));
    assert.match(decisionHtml, /decision-card pending/);
    assert.match(decisionHtml, /decision-batch-tabs/);
    assert.match(decisionHtml, /PostgreSQL/);
    assert.match(decisionHtml, /Database/);
    assert.match(decisionHtml, /Checks/);

    const usageHtml = renderToString(createElement(UsagePage, {
        embedded: true,
        state: { providers: [], rates: [], history: [], allTime: { input: 0, output: 0, cached: 0, USD: 0, IRT: 0 } },
        cliLimits: {
            language: 'en',
            engines: [{
                id: 'codex',
                label: 'Codex CLI',
                available: true,
                authBoundary: 'native',
                installHint: 'npm i -g @openai/codex',
                docsUrl: 'https://openai.com',
                quota: {
                    checkedAt: Date.now(),
                    plan: 'Pro',
                    windows: [{ id: 'w5h', kind: 'session', label: '5h session', usedPercent: 34 }],
                },
            }],
        },
        onBack: () => undefined,
        onSaveModel: () => undefined,
        onRemoveModel: () => undefined,
    }));
    assert.match(usageHtml, /Limits/);
});

test('ApprovalCard displays reason, suggested rule, and elicitation metadata', () => {
    setLocale('en');
    const html = renderToString(createElement(ApprovalCard, {
        payload: {
            approval_id: 'ap-1',
            approvals: [{
                tool_call_id: 'tc-1',
                tool_name: 'run_terminal_command',
                args: { command: 'npm test' },
                reason: 'Runs the workspace test suite',
                suggestedRule: 'npm test',
                elicitation: {
                    serverName: 'github-mcp',
                    mode: 'url',
                    url: 'https://github.com/login/device',
                },
            }],
        },
        onDecide: () => true,
    }));
    assert.match(html, /Runs the workspace test suite/);
    assert.match(html, /npm test/);
    assert.match(html, /github-mcp/);
    assert.match(html, /https:\/\/github\.com\/login\/device/);
});

test('InputBar renders Tab prompt suggestion, Fast Mode chip, and Codex speed tier chip', () => {
    setLocale('en');
    const baseProps = {
        draftKey: 'test:1',
        busy: false,
        connected: true,
        model: 'claude-sonnet-4-6',
        onSend: () => undefined,
        onStop: () => undefined,
        draftText: '',
        onDraftTextChange: () => undefined,
    };

    const claudeHtml = renderToString(createElement(InputBar, {
        ...baseProps,
        promptSuggestion: 'Run npm test and fix any failures',
        onAcceptPromptSuggestion: () => undefined,
        onDismissPromptSuggestion: () => undefined,
        fastMode: true,
        onToggleFastMode: () => undefined,
    }));
    assert.match(claudeHtml, /composer-suggestion-overlay/);
    assert.match(claudeHtml, /Run npm test and fix any failures/);
    assert.match(claudeHtml, /<kbd[^>]*>⇥ Tab<\/kbd>/);
    assert.match(claudeHtml, /class="chip-speed"/);
    assert.doesNotMatch(claudeHtml, /lucide-chevron-up/);

    const codexStandardHtml = renderToString(createElement(InputBar, {
        ...baseProps,
        model: 'gpt-5.4',
        serviceTier: 'standard' as const,
        availableServiceTiers: ['standard', 'fast', 'ultrafast'] as const,
        onSelectServiceTier: () => undefined,
    }));
    assert.doesNotMatch(codexStandardHtml, /class="chip-speed"/);
    assert.doesNotMatch(codexStandardHtml, /Standard/);

    const codexUltraHtml = renderToString(createElement(InputBar, {
        ...baseProps,
        model: 'gpt-5.4',
        serviceTier: 'ultrafast' as const,
        availableServiceTiers: ['standard', 'fast', 'ultrafast'] as const,
        onSelectServiceTier: () => undefined,
    }));
    assert.match(codexUltraHtml, /class="chip-speed"/);
    assert.match(codexUltraHtml, /Ultra/);
});

test('DesktopActivityIsland surfaces background-thread approvals with inline Allow/Deny and hides active-thread approvals', () => {
    const pending = [{
        projectId: 'proj-b',
        projectName: 'Backend API',
        sessionId: 'sess-bg',
        threadTitle: 'Migrate auth table',
        runId: 'run-9',
        editId: 'tc-42',
        file: 'npm test',
        createdAt: Date.now(),
        kind: 'command' as const,
        approvalId: 'ap-99',
        itemIds: ['tc-42'],
        count: 1,
        targetComplete: true,
    }];

    // Hidden when the approval belongs to the currently visible thread and no modal covers it
    const activeHtml = renderToString(createElement(
        XratuMotionRoot,
        { reduced: true, children: createElement(DesktopActivityIsland, {
            language: 'en',
            attention: pending,
            activeProjectId: 'proj-b',
            activeSessionId: 'sess-bg',
            modalOpen: false,
            downloads: [],
            onOpenThread: () => undefined,
            onOpenDownloads: () => undefined,
        }) },
    ));
    assert.doesNotMatch(activeHtml, /Allow once/);

    // Shown with Allow once / Deny / Open when user is in a different thread and the full action is inspectable
    const bgEnHtml = renderToString(createElement(
        XratuMotionRoot,
        { reduced: true, children: createElement(DesktopActivityIsland, {
            language: 'en',
            attention: pending,
            activeProjectId: 'proj-a',
            activeSessionId: 'sess-current',
            modalOpen: false,
            downloads: [],
            onOpenThread: () => undefined,
            onOpenDownloads: () => undefined,
        }) },
    ));
    assert.match(bgEnHtml, /desktop-island-anchor"/);
    assert.match(bgEnHtml, /Backend API/);
    assert.match(bgEnHtml, /\$ npm test/);
    assert.match(bgEnHtml, /desktop-island-code is-full/);
    assert.match(bgEnHtml, /Allow once/);
    assert.match(bgEnHtml, /Deny/);

    // Multi-item or truncated/uninspectable targets keep Open only and never expose Allow once
    const batchHtml = renderToString(createElement(
        XratuMotionRoot,
        { reduced: true, children: createElement(DesktopActivityIsland, {
            language: 'en',
            attention: [{ ...pending[0], itemIds: ['tc-42', 'tc-43'], count: 2, targetComplete: false }],
            activeProjectId: 'proj-a',
            activeSessionId: 'sess-current',
            modalOpen: false,
            downloads: [],
            onOpenThread: () => undefined,
            onOpenDownloads: () => undefined,
        }) },
    ));
    assert.doesNotMatch(batchHtml, /Allow once/);
    assert.doesNotMatch(batchHtml, /Deny/);
    assert.match(batchHtml, /Open/);

    // Shown in Persian RTL for background threads
    const bgFaHtml = renderToString(createElement(
        XratuMotionRoot,
        { reduced: true, children: createElement(DesktopActivityIsland, {
            language: 'fa',
            attention: pending,
            activeProjectId: 'proj-a',
            activeSessionId: 'sess-current',
            modalOpen: false,
            downloads: [],
            onOpenThread: () => undefined,
            onOpenDownloads: () => undefined,
        }) },
    ));
    assert.match(bgFaHtml, /تایید همین بار/);
    assert.match(bgFaHtml, /اجرای دستور/);

    // Hidden while a modal (e.g. Settings) makes the workbench inert so no unclickable island floats over the dialog
    const modalFaHtml = renderToString(createElement(
        XratuMotionRoot,
        { reduced: true, children: createElement(DesktopActivityIsland, {
            language: 'fa',
            attention: pending,
            activeProjectId: 'proj-b',
            activeSessionId: 'sess-bg',
            modalOpen: true,
            downloads: [],
            onOpenThread: () => undefined,
            onOpenDownloads: () => undefined,
        }) },
    ));
    assert.doesNotMatch(modalFaHtml, /desktop-island-root/);
});

test('SubagentAvatarCircles and DesktopAgentGroup render stacked engine avatars with +N overflow in EN and FA', () => {
    const items = [
        { id: 'c1', engineId: 'claude' as const, title: 'Audit auth', tone: 'running' as const },
        { id: 'c2', engineId: 'codex' as const, title: 'Fix tests', tone: 'running' as const },
        { id: 'c3', engineId: 'opencode' as const, title: 'Docs sweep', tone: 'complete' as const },
        { id: 'c4', engineId: 'antigravity' as const, title: 'Perf check', tone: 'queued' as const },
        { id: 'c5', engineId: 'xratu' as const, title: 'Release notes', tone: 'running' as const },
    ];

    const enCircles = renderToString(createElement(SubagentAvatarCircles, {
        items,
        maxVisible: 3,
        language: 'en',
    }));
    assert.match(enCircles, /data-engine="claude"/);
    assert.match(enCircles, /data-engine="codex"/);
    assert.match(enCircles, /data-engine="opencode"/);
    assert.doesNotMatch(enCircles, /data-engine="antigravity"/);
    assert.match(enCircles, /\+2/);

    const faCircles = renderToString(createElement(SubagentAvatarCircles, {
        items,
        maxVisible: 3,
        language: 'fa',
    }));
    assert.match(faCircles, /\+۲/);

    setLocale('en');
    const groupHtml = renderToString(createElement(
        XratuMotionRoot,
        {
            reduced: true,
            children: createElement(DesktopAgentGroup, {
                groupId: 'grp-multi',
                language: 'en',
                expansion: new Map([['grp-multi', true]]),
                onOpen: () => undefined,
                sessions: items.map((item, idx) => ({
                    id: item.id,
                    title: item.title,
                    profile: 'explore',
                    state: idx === 2 ? 'completed' : 'running',
                    engineId: item.engineId,
                    createdAt: 1_700_000_000_000,
                    revision: 1,
                    queued: 0,
                    receipts: [],
                    messages: [],
                })),
            }),
        },
    ));
    assert.match(groupHtml, /xratu-avatar-circles/);
    assert.match(groupHtml, /data-engine="claude"/);
    assert.match(groupHtml, /data-engine="codex"/);
    assert.match(groupHtml, /data-engine="antigravity"/);
    assert.match(groupHtml, /data-engine="xratu"/);
    assert.match(groupHtml, /xratu-avatar-overflow[^>]*>\+2</);
});

test('formatDesktopError recognizes all provider geo-block wordings without false positives', () => {
    const geoSamples = [
        'Error: not supported in your country/region',
        'Service is not available in your country/region/location',
        'unsupported_country_region_territory',
        'Country, region, or territory not supported',
        'Request denied: country not supported',
        'Request denied: region not supported',
        'Request was geo-blocked by upstream',
        'HTTP 451 Unavailable For Legal Reasons',
    ];
    for (const detail of geoSamples) {
        const res = formatDesktopError('en', { detail });
        assert.equal(res.headline, strings.en.errGeoBlocked, `expected geo-block match for: ${detail}`);
        assert.equal(res.suggestNetwork, true);
        assert.equal(res.tone, 'warning');
    }

    const nonGeo = formatDesktopError('en', { detail: 'Model not supported for this endpoint' });
    assert.notEqual(nonGeo.headline, strings.en.errGeoBlocked);
});

test('splitProxyUrl and joinProxyUrl preserve untouched trailing slash on redacted proxy URLs', () => {
    const redacted = 'http://127.0.0.1:8080/';
    const untouched = splitProxyUrl(redacted);
    assert.equal(joinProxyUrl(untouched), redacted, 'untouched redacted proxy URL must round-trip verbatim');

    // Editing host/port drops `raw` so the updated URL is composed normally.
    const edited = { scheme: untouched.scheme, host: untouched.host, port: '9090' };
    assert.equal(joinProxyUrl(edited), 'http://127.0.0.1:9090');
});

test('resolveWorkingDiffScopes and workingFileKey expose both staged and unstaged previews for partially staged files', () => {
    assert.deepEqual(resolveWorkingDiffScopes({ staged: true, unstaged: false }), ['staged']);
    assert.deepEqual(resolveWorkingDiffScopes({ staged: false, unstaged: true }), ['unstaged']);
    assert.deepEqual(resolveWorkingDiffScopes({ staged: true, unstaged: true }), ['staged', 'unstaged']);
    assert.equal(workingFileKey({ path: 'src/a.ts', staged: true, unstaged: true }), 'both:src/a.ts');
    assert.equal(workingFileKey({ path: 'src/a.ts', staged: true, unstaged: false }), 'staged:src/a.ts');
    assert.equal(workingFileKey({ path: 'src/a.ts', staged: false, unstaged: true }), 'unstaged:src/a.ts');
});

test('estimateTerminalDimensions computes clamped PTY cols and rows from container size', () => {
    assert.equal(estimateTerminalDimensions(0, 200), null);
    assert.equal(estimateTerminalDimensions(600, 0), null);

    const normal = estimateTerminalDimensions(720, 360, 12, 18);
    assert.deepEqual(normal, { cols: 100, rows: 20 });

    const tiny = estimateTerminalDimensions(100, 50, 12, 18);
    assert.deepEqual(tiny, { cols: 40, rows: 8 });

    const huge = estimateTerminalDimensions(5000, 5000, 12, 18);
    assert.deepEqual(huge, { cols: 300, rows: 120 });
});

test('withExpandedEscapeBridge injects both Escape and Tab focus-wrap bridge for expanded HTML preview modal', () => {
    const bridged = withExpandedEscapeBridge('<html><body><button>Hi</button></body></html>');
    assert.match(bridged, /xratu\/escape/);
    assert.match(bridged, /xratu\/focus-wrap/);
    assert.match(bridged, /<\/script><\/body>/);
});

test('MCP market matches installed commands or endpoints even after renaming or disabling them', async () => {
    const { hasMarketplaceServer } = await import('../src/DesktopMcpSettings');
    const entry = { serverName: 'docs', install: { kind: 'stdio', command: 'npx', args: ['-y', 'docs'] } };
    const installed = { name: 'renamed', command: 'npx', args: ['-y', 'docs'], disabled: true, source: 'workspace' };
    assert.equal(hasMarketplaceServer(entry, [installed]), true);
    assert.equal(hasMarketplaceServer(entry, [{ ...installed, args: ['-y', 'another'] }]), false);
    assert.equal(hasMarketplaceServer(entry, []), false);
    assert.equal(hasMarketplaceServer({ install: { kind: 'remote', url: 'https://mcp.example.com/' } },
        [{ name: 'test', url: 'https://mcp.example.com' }]), true);
});

test('OpenCode status is scoped by engine and model and expires without a new probe', async () => {
    const { modelNodeView } = await import('../src/useProxyNodes');
    const node = { opencodeStatus: 'clean', opencodeModels: {
        'cli:big-pickle': { status: 'rate_limited', cooldownUntil: 200 },
        'big-pickle': { status: 'clean', validUntil: 150 },
    } };
    assert.equal(modelNodeView(node, 'another-free', 100).opencodeStatus, 'unknown');
    assert.equal(modelNodeView(node, 'cli:big-pickle', 100).opencodeStatus, 'rate_limited');
    assert.equal(modelNodeView(node, 'big-pickle', 100).opencodeStatus, 'clean');
    assert.equal(modelNodeView(node, 'big-pickle', 151).opencodeStatus, 'unknown');
    assert.equal(modelNodeView(node, 'cli:big-pickle', 201).opencodeStatus, 'unknown');
});
