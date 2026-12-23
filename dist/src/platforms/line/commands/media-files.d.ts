import { type LineDownloadedFile } from '../types.js';
export declare function extensionFor(contentType: string, fileName?: string): string;
export declare function downloadAll<T extends {
    object_id: string;
}>(outputDir: string, items: T[], download: (item: T) => Promise<{
    data: Uint8Array;
    contentType: string;
    fileName?: string;
}>): Promise<{
    files: LineDownloadedFile[];
    errors: Array<{
        object_id: string;
        error: string;
    }>;
}>;
export declare function saveMediaFile(outputDir: string, index: number, objectId: string, file: {
    data: Uint8Array;
    contentType: string;
    fileName?: string;
}): LineDownloadedFile;
//# sourceMappingURL=media-files.d.ts.map