import { randomUUID } from 'node:crypto';
import { safeStorage, utilityProcess, type UtilityProcess } from 'electron';
import {
    serviceEventEnvelope, serviceRequest, serviceResponse,
    type Command, type Locale, type Reply,
} from '../shared/contracts';
import type { ServiceEvent } from '../shared/thread-contracts';
import {
    credentialPayload, credentialReply, credentialRequest, legacyCredentialPayload,
    type CredentialRequest,
} from '../shared/credential-broker';
import {
    browserBrokerReply, browserBrokerRequest,
    type BrowserBrokerRequest, type BrowserResultReply,
} from '../shared/workflow-contracts';
import { isAllowedModelEndpoint, isOAuthStorageEndpoint } from '../shared/model-connection';
import type { ExternalApiConfig } from '../shared/api-contracts';

const unavailable: Reply = { status: 'error', code: 'serviceUnavailable' };
const defaultRequestTimeout = 25_000;
const longRequestTimeout = 150_000;
const longRunningCommandTypes = new Set<Command['type']>([
    'cloneGitProject',
    'previewSkill', 'installSkill',
    'newThread',
    'createWorktree',
    'removeWorktree',
    'proxyTestNodes',
    'proxyFindWorkingNode',
    'proxyAddSubscription',
    'proxyRefreshSubscription',
    'proxyRestartCore',
    'proxyScanExternalClients',
    'proxyCommitExternalImport',
    'detectCliEngines',
    'refreshCliQuota',
    'installOpenCodeEngine',
    'installAntigravityEngine',
    'removeAntigravityEngine',
    'antigravityAuthStart',
    'antigravityAuthLogout',
    'discoverLocalRuntimes',
    'inspectConnectionModels',
]);
const quitTimeout = 2_000;
const livenessPingTimeout = 4_000;

async function useKeyring(request: CredentialRequest) {
    const { id } = request;
    const unavailable = { outcome: 'unavailable', id } as const;
    const endpoint = request.operation === 'seal' ? request.payload.endpoint : request.endpoint;
    if (!isAllowedModelEndpoint(endpoint, true) && !isOAuthStorageEndpoint(endpoint)) return unavailable;
    try {
        // The selected Linux backend must be an actual keyring. Electron's
        // basic_text backend also reports available encryption.
        const linux = process.platform === 'linux';
        if (linux) {
            if (!safeStorage.isEncryptionAvailable() ||
                !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) return unavailable;
        } else if (!await safeStorage.isAsyncEncryptionAvailable()) return unavailable;
        if (request.operation === 'seal') {
            const value = JSON.stringify(request.payload);
            // Electron 45 exposes its selected backend for the synchronous API only.
            const sealed = linux ? safeStorage.encryptString(value) : await safeStorage.encryptStringAsync(value);
            return { outcome: 'sealed', id, sealed: sealed.toString('base64') } as const;
        }
        const sealed = Buffer.from(request.sealed, 'base64');
        const result = linux ? safeStorage.decryptString(sealed) : (await safeStorage.decryptStringAsync(sealed)).result;
        const parsedJson: unknown = JSON.parse(result);
        const modern = credentialPayload.safeParse(parsedJson);
        if (modern.success) {
            if (modern.data.ownerId !== request.ownerId || modern.data.endpoint !== request.endpoint) return unavailable;
            return { outcome: 'unsealed', id, key: modern.data.key } as const;
        }
        const legacy = legacyCredentialPayload.safeParse(parsedJson);
        if (legacy.success) {
            if (legacy.data.projectId !== request.ownerId || legacy.data.endpoint !== request.endpoint) return unavailable;
            return { outcome: 'unsealed', id, key: legacy.data.key } as const;
        }
        return unavailable;
    } catch {
        return unavailable;
    }
}

interface PendingRequest {
    done: Promise<Reply>;
    complete(reply: Reply): void;
}

export class ProjectService {
    private child?: UtilityProcess;
    private stopping = false;
    private quitting = false;
    private readonly pending = new Map<string, PendingRequest>();
    private activePing?: { id: string; resolve: (alive: boolean) => void; timer: ReturnType<typeof setTimeout> };

    constructor(
        private readonly entry: string,
        private readonly dataDirectory: string,
        private readonly defaultLocale: Locale,
        private readonly onLost: () => void,
        private readonly onEvent: (event: ServiceEvent) => void = () => undefined,
        private readonly onBrowserBroker?: (req: BrowserBrokerRequest) => Promise<BrowserResultReply>,
        private readonly apiOnly = false,
        private readonly apiConfig?: Partial<ExternalApiConfig>,
    ) {}

    private start(): UtilityProcess {
        const child = utilityProcess.fork(this.entry, [this.dataDirectory, this.defaultLocale,
            ...(this.apiOnly ? ['--api-only', JSON.stringify(this.apiConfig ?? {})] : [])], {
            serviceName: 'Xratu Project Service',
        });
        this.child = child;
        // Electron reports the subsequent exit separately. Do not log the V8 report.
        child.on('error', () => undefined);
        child.on('message', (message: unknown) => {
            if (this.child !== child) return;
            if (message && typeof message === 'object' && 'pong' in message && typeof (message as { pong?: unknown }).pong === 'string') {
                const pongId = (message as { pong: string }).pong;
                if (this.activePing && this.activePing.id === pongId) {
                    const ping = this.activePing;
                    this.activePing = undefined;
                    clearTimeout(ping.timer);
                    ping.resolve(true);
                }
                return;
            }
            const response = serviceResponse.safeParse(message);
            if (response.success) {
                this.pending.get(response.data.id)?.complete(response.data.reply);
                return;
            }
            const pushed = serviceEventEnvelope.safeParse(message);
            if (pushed.success) {
                this.onEvent(pushed.data.event);
                return;
            }
            const request = credentialRequest.safeParse(message);
            if (request.success) {
                void useKeyring(request.data).then(reply => {
                    if (this.child === child) child.postMessage(credentialReply.parse(reply));
                }).catch(() => undefined);
                return;
            }
            const browserReq = browserBrokerRequest.safeParse(message);
            if (browserReq.success && this.onBrowserBroker) {
                void this.onBrowserBroker(browserReq.data).then((result) => {
                    if (this.child === child) {
                        child.postMessage(browserBrokerReply.parse({ broker: 'browser', id: browserReq.data.id, result }));
                    }
                }).catch(() => undefined);
            }
        });
        child.once('exit', () => {
            if (this.child !== child) return;
            this.child = undefined;
            this.stopping = false;
            if (this.activePing) {
                const ping = this.activePing;
                this.activePing = undefined;
                clearTimeout(ping.timer);
                ping.resolve(false);
            }
            for (const request of this.pending.values()) request.complete(unavailable);
            if (!this.quitting) this.onLost();
        });
        return child;
    }

    private probeLiveness(child: UtilityProcess): void {
        if (this.child !== child || this.stopping || this.quitting || this.activePing) return;
        const id = randomUUID();
        const timer = setTimeout(() => {
            if (this.activePing?.id !== id) return;
            this.activePing = undefined;
            if (this.child !== child || this.stopping || this.quitting) return;
            this.stopping = true;
            child.kill();
            for (const request of this.pending.values()) request.complete(unavailable);
        }, livenessPingTimeout);
        this.activePing = {
            id,
            timer,
            resolve: () => undefined,
        };
        try {
            child.postMessage({ ping: id });
        } catch {
            clearTimeout(timer);
            this.activePing = undefined;
            if (this.child === child && !this.stopping) {
                this.stopping = true;
                child.kill();
                for (const request of this.pending.values()) request.complete(unavailable);
            }
        }
    }

    async request(command: Command): Promise<Reply> {
        if (this.quitting || this.stopping) return unavailable;
        let child: UtilityProcess;
        try {
            child = this.child ?? this.start();
        } catch {
            return unavailable;
        }
        const id = randomUUID();
        const message = serviceRequest.parse({ id, command });
        const { promise, resolve } = Promise.withResolvers<Reply>();
        // CLI pool checks run up to three standalone probes at a time. Results
        // stream while they run, even if several batches hit the 25s timeout.
        const isOpenCodePoolCmd = command.type === 'proxyTestNodes' || command.type === 'proxyFindWorkingNode';
        const timeoutMs = isOpenCodePoolCmd && command.useOpenCodeCli
            ? 15 * 60_000
            : isOpenCodePoolCmd && command.target === 'opencode'
                ? 5 * 60_000
                : longRunningCommandTypes.has(command.type) ? longRequestTimeout : defaultRequestTimeout;
        const timer = setTimeout(() => {
            const entry = this.pending.get(id);
            if (!entry) return;
            entry.complete(unavailable);
            if (this.child !== child) return;
            if (command.type === 'shutdown') {
                this.stopping = true;
                child.kill();
                for (const request of this.pending.values()) request.complete(unavailable);
                return;
            }
            try {
                child.postMessage({ cancelRequestId: id });
            } catch {
                // Best effort cancellation signal.
            }
            this.probeLiveness(child);
        }, timeoutMs);
        this.pending.set(id, {
            done: promise,
            complete: (reply) => {
                clearTimeout(timer);
                this.pending.delete(id);
                resolve(reply);
            },
        });
        try {
            child.postMessage(message);
        } catch {
            this.pending.get(id)?.complete(unavailable);
        }
        return promise;
    }

    async close(): Promise<void> {
        const child = this.child;
        if (!child) {
            this.quitting = true;
            return;
        }
        const drained = this.request({ type: 'shutdown' });
        this.quitting = true;
        await drained;

        await Promise.all([...this.pending.values()].map((request) => request.done));
        if (child !== this.child) return;

        await new Promise<void>((resolve) => {
            const exited = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                child.removeListener('exit', exited);
                resolve();
            }, quitTimeout);
            child.once('exit', exited);
            child.kill();
        });
    }
}
