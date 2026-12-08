import { createContext, useContext, useEffect, useRef, useState } from 'react';

export const TranscriptClipboard = createContext<((text: string) => Promise<boolean>) | null>(null);

export function useTranscriptCopy() {
    const writeText = useContext(TranscriptClipboard);
    const [status, setStatus] = useState<'copied' | 'failed'>();
    const attempt = useRef(0);

    useEffect(() => () => { attempt.current++; }, []);
    useEffect(() => {
        if (!status) return;
        const timeout = setTimeout(() => setStatus(undefined), 1500);
        return () => clearTimeout(timeout);
    }, [status]);

    async function copy(text: string) {
        if (!writeText) return;
        const id = ++attempt.current;
        setStatus(undefined);
        const copied = await writeText(text).catch(() => false);
        if (attempt.current === id) setStatus(copied ? 'copied' : 'failed');
    }

    return { copy, status };
}
