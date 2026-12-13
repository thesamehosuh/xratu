import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { locale, serviceEventEnvelope, serviceRequest, serviceResponse } from '../shared/contracts';
import { credentialReply, credentialRequest, type CredentialReply } from '../shared/credential-broker';
import {
    browserBrokerReply,
    browserBrokerRequest,
    type BrowserCommandInput,
    type BrowserResultReply,
} from '../shared/workflow-contracts';
import { createXratuServiceCore, type KeyringBrokerCommand } from './service-core';
import { externalApiConfigSchema } from '../shared/api-contracts';

const boot = z.tuple([z.string().refine(path.isAbsolute), locale, z.literal('--api-only').optional(), z.string().optional()]).parse(process.argv.slice(2));
const apiOnly = boot[2] === '--api-only';
const apiConfig = externalApiConfigSchema.partial().parse(boot[3] ? JSON.parse(boot[3]) : {});
const parent = process.parentPort;
if (!parent) throw new Error('Project service requires an Electron parent process');

const keyRequests = new Map<string, (reply?: CredentialReply) => void>();
const browserRequests = new Map<string, (reply: BrowserResultReply) => void>();
const inFlight = new Set<Promise<void>>();

async function keyring(command: KeyringBrokerCommand): Promise<CredentialReply | undefined> {
    const id = randomUUID();
    const request = credentialRequest.parse({ ...command, id });
    const { promise, resolve } = Promise.withResolvers<CredentialReply | undefined>();
    keyRequests.set(id, resolve);
    const timer = setTimeout(() => resolve(undefined), 3000);
    try {
        parent!.postMessage(request);
        return await promise;
    } finally {
        clearTimeout(timer);
        keyRequests.delete(id);
    }
}

async function browserBroker(
    cmd: BrowserCommandInput,
    offline: boolean,
    signal?: AbortSignal,
): Promise<BrowserResultReply> {
    if (signal?.aborted) {
        return {
            status: 'browserResult',
            state: {
                browserId: '',
                status: 'closed',
                url: '',
                title: '',
                loading: false,
                viewport: { width: 1280, height: 800 },
                viewportMode: 'fixed',
                consoleErrors: [],
                failedRequests: [],
                error: 'Browser command cancelled.',
            },
            error: 'Browser command cancelled.',
        };
    }
    const id = randomUUID();
    const request = browserBrokerRequest.parse({
        broker: 'browser',
        id,
        offline,
        command: { ...cmd, type: 'browserCommand' },
    });
    const { promise, resolve } = Promise.withResolvers<BrowserResultReply>();
    browserRequests.set(id, resolve);
    const timeoutMs = cmd.action === 'waitFor' ? Math.min(35_000, (cmd.timeoutMs ?? 10_000) + 5_000) : 25_000;
    const onAbort = () => {
        resolve({
            status: 'browserResult',
            state: {
                browserId: '',
                status: 'closed',
                url: '',
                title: '',
                loading: false,
                viewport: { width: 1280, height: 800 },
                viewportMode: 'fixed',
                consoleErrors: [],
                failedRequests: [],
                error: 'Browser command cancelled.',
            },
            error: 'Browser command cancelled.',
        });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
        resolve({
            status: 'browserResult',
            state: {
                browserId: '',
                status: 'error',
                url: '',
                title: '',
                loading: false,
                viewport: { width: 1280, height: 800 },
                viewportMode: 'fixed',
                consoleErrors: [],
                failedRequests: [],
                error: 'Shared browser host timed out.',
            },
            error: 'Shared browser host timed out.',
        });
    }, timeoutMs);
    try {
        parent!.postMessage(request);
        return await promise;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        browserRequests.delete(id);
    }
}

const core = createXratuServiceCore({
    dataDirectory: boot[0],
    defaultLocale: boot[1],
    headless: apiOnly,
    nativeHostPid: process.ppid,
    externalApiOverride: apiOnly ? { ...apiConfig, enabled: true } : undefined,
    hasBrowserCapability: true,
    hasKeyringCapability: true,
    onEvent: (event) => {
        try {
            parent.postMessage(serviceEventEnvelope.parse({ event }));
        } catch {
            // Ignore if parent port closed during shutdown.
        }
    },
    keyring,
    browserBroker,
});

const cancelledRequests = new Set<string>();
const activeRequestControllers = new Map<string, AbortController>();

parent.on('message', ({ data }) => {
    if (data && typeof data === 'object' && 'ping' in data && typeof (data as { ping?: unknown }).ping === 'string') {
        try {
            parent.postMessage({ pong: (data as { ping: string }).ping });
        } catch {
            // Ignore if parent port closed during shutdown.
        }
        return;
    }
    if (data && typeof data === 'object' && 'cancelRequestId' in data && typeof (data as { cancelRequestId?: unknown }).cancelRequestId === 'string') {
        const cancelId = (data as { cancelRequestId: string }).cancelRequestId;
        cancelledRequests.add(cancelId);
        const controller = activeRequestControllers.get(cancelId);
        if (controller) {
            controller.abort();
        }
        return;
    }
    const credential = credentialReply.safeParse(data);
    if (credential.success) {
        keyRequests.get(credential.data.id)?.(credential.data);
        return;
    }
    const browserRes = browserBrokerReply.safeParse(data);
    if (browserRes.success) {
        browserRequests.get(browserRes.data.id)?.(browserRes.data.result);
        return;
    }
    const request = serviceRequest.safeParse(data);
    if (!request.success) return;
    const { id, command } = request.data;
    const controller = new AbortController();
    if (cancelledRequests.has(id)) {
        controller.abort();
    }
    activeRequestControllers.set(id, controller);
    const task = (async () => {
        try {
            const reply = await core.handle(command, undefined, controller.signal);
            if (!cancelledRequests.delete(id) && !controller.signal.aborted) {
                parent.postMessage(serviceResponse.parse({ id, reply }));
            }
        } catch {
            if (!cancelledRequests.delete(id) && !controller.signal.aborted) {
                parent.postMessage({ id, reply: { status: 'error', code: 'storageUnavailable' } });
            }
        }
    })();
    inFlight.add(task);
    void task.finally(() => {
        activeRequestControllers.delete(id);
        cancelledRequests.delete(id);
        inFlight.delete(task);
    });
});
