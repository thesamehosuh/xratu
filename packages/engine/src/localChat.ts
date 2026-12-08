import { xratuEngine } from './engines/xratuEngine';
import { isLoopbackUrl, setOfflineMode } from './networkPolicy';

/** Run in a dedicated local-only process. Network policy currently has process scope. */
export async function streamLocalChat(
    baseUrl: string, model: string, prompt: string, signal: AbortSignal,
    onText: (text: string) => void,
): Promise<void> {
    if (!isLoopbackUrl(baseUrl)) throw new Error('Choose a loopback HTTP model endpoint.');
    if (!model.trim() || !prompt.trim()) throw new Error('Provide a model name and prompt.');
    setOfflineMode(true);
    const request = {
        baseUrl, model, signal, userText: prompt, systemPrompt: 'Answer the user directly.',
        tools: [], maxRounds: 1,
    };
    const events = xratuEngine.runTurn({
        model, signal, prompt, workspace: '', plan: true, yolo: false, localRequest: request,
    }, {
        questions: { ask: async () => ({ kind: "dismissed" }) },
        approvals: { requestApproval: async () => ({}) },
        executor: { execute: async () => { throw new Error('No tools available in local chat.'); } },
    });
    for await (const event of events) {
        if (event.type === 'chunk') onText(event.value);
        if (event.type === 'error') throw new Error(event.value);
    }
    signal.throwIfAborted();
}

async function main(): Promise<void> {
    const [url, model, ...words] = process.argv.slice(2);
    if (!url || !model || !words.length) {
        throw new Error('Usage: npm run local-chat -- <loopback-url> <model> "<prompt>"');
    }
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once('SIGINT', cancel);
    try {
        await streamLocalChat(url, model, words.join(' '), stop.signal, text => process.stdout.write(text));
        process.stdout.write('\n');
    } finally {
        process.off('SIGINT', cancel);
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = error.name === 'AbortError' ? 130 : 1;
    });
}
