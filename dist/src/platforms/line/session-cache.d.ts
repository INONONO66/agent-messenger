export declare function cacheTtlMs(): number;
export declare class SessionCache {
    private readonly path;
    private readonly token;
    constructor(path: string, authToken: string);
    read<T>(key: string, now?: number): T | undefined;
    write<T>(key: string, value: T, options?: {
        now?: number;
        expiresAt?: number;
    }): void;
    clear(): void;
    private readAll;
}
//# sourceMappingURL=session-cache.d.ts.map