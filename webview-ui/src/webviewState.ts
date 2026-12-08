interface StateBackend {
    getState(): unknown;
    setState(state: unknown): void;
}

let backend: StateBackend | undefined;
let memory: Record<string, unknown> = {};

export function setWebviewStateBackend(value: StateBackend): void {
    backend = value;
}

export function getWebviewState(): Record<string, unknown> {
    const state = backend ? backend.getState() : memory;
    return state && typeof state === 'object' && !Array.isArray(state) ? state as Record<string, unknown> : {};
}

export function patchWebviewState(patch: Record<string, unknown>): void {
    const state = { ...getWebviewState(), ...patch };
    if (backend) backend.setState(state);
    else memory = state;
}
