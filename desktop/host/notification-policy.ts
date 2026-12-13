/** The originating client owns notifications for API/SDK turns. */
export class NotificationPolicy {
    private readonly externalThreads = new Set<string>();
    constructor(private readonly apiOnly: boolean) {}
    observe(projectId: string, sessionId: string | null, externalOrigin = false): void {
        if (!sessionId) return;
        const key = `${projectId}:${sessionId}`;
        if (externalOrigin) this.externalThreads.add(key);
        else this.externalThreads.delete(key);
    }
    allows(projectId: string, sessionId: string): boolean {
        return !this.apiOnly && !this.externalThreads.has(`${projectId}:${sessionId}`);
    }
}
