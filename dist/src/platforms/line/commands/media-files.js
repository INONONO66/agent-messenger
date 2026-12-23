import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LineError } from '../types.js';
const EXTENSIONS = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'audio/mp4': 'm4a',
    'application/pdf': 'pdf',
};
// Prefers the original file name's extension (FILE messages: a .m4a must not become
// .mp4 just because both are MP4 containers), then the MIME mapping, then "bin".
export function extensionFor(contentType, fileName) {
    const fromName = fileName?.match(/\.([A-Za-z0-9]{1,8})$/)?.[1];
    if (fromName)
        return fromName.toLowerCase();
    return EXTENSIONS[contentType.split(';')[0].trim().toLowerCase()] ?? 'bin';
}
// Downloads and saves items one by one; a failed download or save is reported in
// `errors` and the remaining items are still attempted.
export async function downloadAll(outputDir, items, download) {
    const files = [];
    const errors = [];
    for (const [index, item] of items.entries()) {
        try {
            files.push(saveMediaFile(outputDir, index, item.object_id, await download(item)));
        }
        catch (error) {
            errors.push({ object_id: item.object_id, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return { files, errors };
}
// Object IDs can contain characters that are unsafe in file names (e.g. "." or "=").
function safeName(value) {
    return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}
export function saveMediaFile(outputDir, index, objectId, file) {
    const dir = resolve(outputDir);
    mkdirSync(dir, { recursive: true });
    const name = `${String(index + 1).padStart(3, '0')}-${safeName(objectId)}.${extensionFor(file.contentType, file.fileName)}`;
    const path = join(dir, name);
    try {
        // 'wx' fails instead of truncating a file a previous download (or the user) left there.
        writeFileSync(path, file.data, { flag: 'wx' });
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
        // Same bytes means an earlier run already saved it: count it as saved so a rerun
        // can finish. Different content is never overwritten.
        if (!Buffer.from(file.data).equals(readFileSync(path))) {
            throw new LineError('file_exists', `Refusing to overwrite existing file: ${path}`);
        }
    }
    return { object_id: objectId, path, content_type: file.contentType, size: file.data.length };
}
//# sourceMappingURL=media-files.js.map