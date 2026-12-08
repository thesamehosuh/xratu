export interface ManualCodeSlot {
    readonly promise: Promise<string>;
    submit(code: string): void;
    release(): void;
}

export function createManualCodeSlot(): ManualCodeSlot {
    let settle!: (code: string) => void;
    let settled = false;
    const promise = new Promise<string>((resolve) => {
        settle = (code: string) => {
            if (settled) return;
            settled = true;
            resolve(code);
        };
    });
    return {
        promise,
        submit: (code: string) => settle(code),
        release: () => settle(''),
    };
}
