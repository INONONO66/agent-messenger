export declare class WriteCommittedError extends Error {
    constructor(cause: unknown);
}
export declare function writeFileAtomic(path: string, content: string): Promise<void>;
export declare function syncDirectory(dir: string): Promise<void>;
//# sourceMappingURL=atomic-file.d.ts.map