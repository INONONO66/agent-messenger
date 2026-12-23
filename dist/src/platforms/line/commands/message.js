import { Command } from 'commander';
import { handleError } from '../../../shared/utils/error-handler.js';
import { formatOutput } from '../../../shared/utils/output.js';
import { LineClient } from '../client.js';
import { assertMessageId } from '../message-id.js';
import { parseCount } from './count-option.js';
import { saveMediaFile } from './media-files.js';
async function listAction(chatId, options) {
    let client;
    try {
        client = await new LineClient().login();
        const count = options.count ? Number.parseInt(options.count, 10) : 20;
        const messages = await client.getMessages(chatId, { count });
        console.log(formatOutput(messages, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
async function sendAction(chatId, text, options) {
    let client;
    try {
        if (options.replyTo !== undefined)
            assertMessageId(options.replyTo, '--reply-to value');
        client = await new LineClient().login();
        const result = options.replyTo !== undefined
            ? await client.sendMessage(chatId, text, { replyTo: options.replyTo })
            : await client.sendMessage(chatId, text);
        console.log(formatOutput(result, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
async function downloadAction(chatId, messageIds, options) {
    let client;
    try {
        client = await new LineClient().login();
        const outputDir = options.output ?? `line-media-${chatId}`;
        const files = [];
        const errors = [];
        // Save each attachment as soon as it arrives so the batch is never held in memory.
        for await (const item of client.downloadMessageMedia(chatId, { messageIds, count: options.count })) {
            if ('error' in item) {
                errors.push(item);
                continue;
            }
            try {
                const saved = saveMediaFile(outputDir, files.length, item.message_id, {
                    data: item.data,
                    contentType: item.mimeType,
                    fileName: item.fileName,
                });
                files.push({ message_id: item.message_id, ...saved });
            }
            catch (error) {
                errors.push({ message_id: item.message_id, error: error instanceof Error ? error.message : String(error) });
            }
        }
        console.log(formatOutput({ chat_id: chatId, files, errors }, options.pretty));
    }
    catch (error) {
        handleError(error);
    }
    finally {
        client?.close();
    }
}
export const messageCommand = new Command('message')
    .description('LINE message commands')
    .addCommand(new Command('list')
    .description('List messages in a chat room')
    .argument('<chat-id>', 'Chat room MID')
    .option('-n, --count <number>', 'Number of messages to fetch', '20')
    .option('--pretty', 'Pretty print JSON output')
    .action(listAction))
    .addCommand(new Command('send')
    .description('Send a text message to a chat room')
    .argument('<chat-id>', 'Chat room MID')
    .argument('<text>', 'Message text')
    .option('--reply-to <message-id>', 'Send as a quoted reply to this message ID')
    .option('--pretty', 'Pretty print JSON output')
    .action(sendAction))
    .addCommand(new Command('download')
    .description('Download images, videos, audio and files sent as chat messages (decrypts Letter Sealing)')
    .argument('<chat-id>', 'Chat room MID')
    .argument('[message-ids...]', 'Specific message IDs; omit to download every media message in the window')
    .option('-n, --count <number>', 'How many recent messages to search', parseCount, 50)
    .option('-o, --output <dir>', 'Output directory (default: ./line-media-<chat-id>)')
    .option('--pretty', 'Pretty print JSON output')
    .action(downloadAction));
//# sourceMappingURL=message.js.map