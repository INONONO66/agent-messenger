import { Command } from 'commander';
import { handleError } from '../../../shared/utils/error-handler.js';
import { formatOutput } from '../../../shared/utils/output.js';
import { LineClient } from '../client.js';
import { LineError } from '../types.js';
import { downloadAll } from './media-files.js';
// The v3 photos endpoint is read in one request and its continuation contract is
// unverified for large albums, so cross-check against the album's photo_count and
// fail loudly instead of passing off a partial list as the whole album.
async function getAllAlbumPhotos(client, chatId, albumId) {
    const [albums, photos] = await Promise.all([client.getAlbums(chatId), client.getAlbumPhotos(chatId, albumId)]);
    const expected = albums.find((album) => album.album_id === albumId)?.photo_count;
    if (expected === undefined) {
        throw new LineError('album_unverified', `Album ${albumId} has no photo count in the album list, so the listing cannot be verified as complete`);
    }
    if (photos.length < expected) {
        throw new LineError('album_incomplete', `Album ${albumId} returned ${photos.length} of ${expected} photos; the listing is incomplete`);
    }
    return photos;
}
async function listAction(chatId, options) {
    let client;
    try {
        client = await new LineClient().login();
        const albums = await client.getAlbums(chatId);
        console.log(formatOutput(albums, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
async function photosAction(chatId, albumId, options) {
    let client;
    try {
        client = await new LineClient().login();
        const photos = await getAllAlbumPhotos(client, chatId, albumId);
        console.log(formatOutput(photos, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
async function downloadAction(chatId, albumId, options) {
    let client;
    try {
        client = await new LineClient().login();
        const session = client;
        const photos = await getAllAlbumPhotos(session, chatId, albumId);
        const outputDir = options.output ?? `line-album-${albumId}`;
        const { files, errors } = await downloadAll(outputDir, photos, (photo) => session.downloadAlbumPhoto(chatId, albumId, photo.object_id));
        console.log(formatOutput({ album_id: albumId, chat_id: chatId, files, errors }, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
export const albumCommand = new Command('album')
    .description('LINE album commands for group and room chats')
    .addCommand(new Command('list')
    .description('List albums in a chat')
    .argument('<chat-id>', 'Chat room MID')
    .option('--pretty', 'Pretty print JSON output')
    .action(listAction))
    .addCommand(new Command('photos')
    .description('List photos in an album')
    .argument('<chat-id>', 'Chat room MID')
    .argument('<album-id>', 'Album ID (from album list)')
    .option('--pretty', 'Pretty print JSON output')
    .action(photosAction))
    .addCommand(new Command('download')
    .description('Download all photos of an album')
    .argument('<chat-id>', 'Chat room MID')
    .argument('<album-id>', 'Album ID')
    .option('-o, --output <dir>', 'Output directory (default: ./line-album-<album-id>)')
    .option('--pretty', 'Pretty print JSON output')
    .action(downloadAction));
//# sourceMappingURL=album.js.map