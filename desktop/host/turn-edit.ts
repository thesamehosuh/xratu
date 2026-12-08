import { randomUUID } from 'node:crypto';
import type { LocalToolCall } from '../../packages/engine/src/local/localTypes';
import type { EditReceipt } from '../shared/thread-contracts';
import { saveEditCheckpoint } from './edit-checkpoints';
import { EditConflict, inAppData, previewEdit, replaceReviewedFile } from './project-edit';

export const writeTool = {
    name: 'write_file',
    description: 'Propose an overwrite of one existing UTF-8 project file under 32 KiB. The user must approve its preview.',
    inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, new_content: { type: 'string' }, mode: { enum: ['overwrite'] } },
        required: ['path', 'new_content'],
        additionalProperties: false,
    },
    requiresApproval: true,
};

export interface EditCheckpoint {
    before: string;
    after: string;
}

export class TurnEdit {
    receipt?: EditReceipt;
    checkpoint?: EditCheckpoint;
    private proposal?: Awaited<ReturnType<typeof previewEdit>>;
    private approvedCall?: LocalToolCall;
    private decide?: (approve: boolean) => void;

    constructor(private readonly workspace: string, private readonly directory: string,
        private readonly appData: string, private readonly persist: () => Promise<void>,
        private readonly onStateChange?: () => void) {}

    get visibleReceipt(): EditReceipt | undefined {
        return this.receipt?.state === 'pending' && !this.decide ? undefined : this.receipt;
    }

    resolve(id: string, approve: boolean): boolean {
        if (this.receipt?.id !== id || !this.decide) return false;
        const decide = this.decide;
        this.decide = undefined;
        decide(approve);
        return true;
    }

    async request(calls: LocalToolCall[], signal: AbortSignal): Promise<Record<string, boolean>> {
        if (calls.length !== 1 || this.receipt || calls[0].name !== writeTool.name) return {};
        const call = calls[0];
        const proposal = await previewEdit(this.workspace, call.arguments).catch(() => undefined);
        if (!proposal || inAppData(this.appData, proposal.current.file) || signal.aborted) return {};
        const receipt = { id: randomUUID(), state: 'pending', diff: proposal.diff } satisfies EditReceipt;
        const decision = Promise.withResolvers<boolean>();
        // Persist the review before showing it. A crash can then show an
        // interrupted review without reconstructing or resuming the action.
        this.receipt = receipt;
        await this.persist();
        if (signal.aborted) {
            this.receipt = { ...receipt, state: 'interrupted' };
            return {};
        }
        const abort = () => decision.resolve(false);
        signal.addEventListener('abort', abort, { once: true });
        try {
            this.decide = decision.resolve;
            this.onStateChange?.();
            const approved = await decision.promise;
            this.receipt = { ...receipt, state: signal.aborted ? 'interrupted' : approved ? 'approved' : 'denied' };
            await this.persist();
            this.onStateChange?.();
            if (!approved || signal.aborted) return {};
            this.proposal = proposal;
            this.approvedCall = call;
            return Object.fromEntries([[call.id, true]]);
        } finally {
            this.decide = undefined;
            signal.removeEventListener('abort', abort);
        }
    }

    async execute(call: LocalToolCall, signal: AbortSignal) {
        const { proposal, receipt, approvedCall } = this;
        this.approvedCall = undefined;
        if (!proposal || !receipt || receipt.state !== 'approved' || call !== approvedCall) {
            return { output: 'This edit has no current approval.', isError: true };
        }
        try {
            this.checkpoint = await saveEditCheckpoint(this.directory, proposal.current.bytes, proposal.bytes, signal);
            await this.persist();
            signal.throwIfAborted();
            await replaceReviewedFile(this.workspace, proposal.current, proposal.bytes, signal);
        } catch (error) {
            const state = signal.aborted ? 'interrupted' : error instanceof EditConflict ? 'conflict' : 'failed';
            this.receipt = { ...receipt, state };
            await this.persist();
            this.onStateChange?.();
            const output = state === 'conflict' ? 'The file changed after review. Request a fresh review.'
                : state === 'failed' ? 'Could not save the private Git checkpoint or replace the file.' : 'The edit was interrupted.';
            return { output, isError: true };
        }
        this.receipt = { ...receipt, state: 'applied' };
        await this.persist();
        this.onStateChange?.();
        return { output: `Updated ${proposal.current.path}.` };
    }
}
