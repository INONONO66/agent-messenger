import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadOptional, MissingDependencyError } from '../../shared/optional-dependency.js';
import { runPreSendHook } from '../../shared/pre-send-hook.js';
import { getConfigDir } from '../../shared/utils/config-dir.js';
import { parseJsonPreservingIntegers } from '../../shared/utils/exact-json.js';
import { LineCredentialManager } from './credential-manager.js';
import { ensureSelfKeyForMid, hasSelfKeyForMid, migrateOwnE2EEKeys } from './e2ee-storage.js';
import { assertMessageId, MAX_MESSAGE_ID } from './message-id.js';
import { SessionCache } from './session-cache.js';
import { LineError } from './types.js';
const LINEJS_PACKAGES = ['thrift', 'node-int64', 'node-bignumber', 'crypto-js', 'curve25519-js', 'tweetnacl'];
// The vendored LINE runtime is the only user of these packages, so it loads when a session starts.
function loadLinejs() {
    return loadOptional('LINE', LINEJS_PACKAGES, async () => {
        const [{ BaseClient }, { FileStorage }, client] = await Promise.all([
            import('@/vendor/linejs/base/mod.js'),
            import('@/vendor/linejs/base/storage/mod.js'),
            import('@/vendor/linejs/client/mod.js'),
        ]);
        return { ...client, BaseClient, FileStorage };
    });
}
// Group/room Notes moved from /mh/api to the note gateway; the vendored
// timeline.getPost/listPost still call /mh/api/v57 and get a 500 for chat homes.
const NOTE_API = '/ext/note/nt/api/v57';
const ALBUM_API = '/ext/album/api/v3';
const OBS_ORIGIN = 'https://obs.line-apps.com';
// Album photo downloads need a channel token issued for the album channel,
// not the timeline channel the vendored client initialises.
const ALBUM_CHANNEL_ID = '1375220249';
// The timeline/Notes channel the vendored client also uses (timeline.initTimeline).
const TIMELINE_CHANNEL_ID = '1341209850';
const PROFILE_CACHE_KEY = 'profile';
// Rebuilds a session without the getProfile round trip when this account's profile was
// cached within the TTL. linejs only needs authToken + profile.mid to make calls; the
// token itself is validated by the first real request.
function restoreSessionFromCache(linejs, cache, storage, creds, device) {
    const profile = cache.read(PROFILE_CACHE_KEY);
    if (!profile || profile.mid !== creds.account_id)
        return undefined;
    const base = new linejs.BaseClient({ device, storage });
    base.authToken = creds.auth_token;
    base.profile = profile;
    return new linejs.Client(base);
}
function cacheProfile(cache, profile) {
    const p = profile;
    if (!p?.mid)
        return;
    cache.write(PROFILE_CACHE_KEY, {
        mid: p.mid,
        ...(p.displayName && { displayName: p.displayName }),
    });
}
// Same headers the vendored timeline.initTimeline builds, but with a caller-supplied
// (possibly cached) channel token instead of always issuing a new one.
function timelineHeaders(client, channelToken) {
    const base = client.base;
    return {
        'x-line-bdbtemplateversion': 'v1',
        'x-lsr': 'JP',
        'user-agent': base.request.userAgent,
        'x-line-channeltoken': channelToken,
        'accept-encoding': 'gzip',
        'x-line-global-config': 'discover.enable=true; follow.enable=true; reboot.phase=scenario',
        'x-line-mid': String(base.profile?.mid ?? ''),
        'x-line-access': String(base.authToken ?? ''),
        'content-type': 'application/json; charset=UTF-8',
        'x-line-application': base.request.systemType,
        'x-lal': 'ja_JP',
        'x-lpv': '1',
        'x-lhm': 'GET',
    };
}
const AUTH_REJECTED_STATUSES = new Set([401, 403]);
function channelTokenRejected(what, status) {
    return new LineError('channel_token_rejected', `${what} rejected the channel token (${status})`);
}
// ChannelToken.expiration is an epoch value; accept seconds or milliseconds.
function expirationToMs(expiration) {
    const n = Number(expiration);
    if (!Number.isFinite(n) || n <= 0)
        return undefined;
    return n < 1e12 ? n * 1000 : n;
}
// History returns contentType as the enum name; numeric codes cover raw/unparsed shapes.
const MEDIA_CONTENT_TYPES = new Set(['IMAGE', 'VIDEO', 'AUDIO', 'FILE', '1', '2', '3', '14']);
const FILE_CONTENT_TYPES = new Set(['FILE', '14']);
const LINE_MEDIA_DOMAINS = ['line-apps.com', 'line-scdn.net'];
function lineMediaUrl(value) {
    if (!value || !URL.canParse(value))
        return undefined;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password)
        return undefined;
    const host = url.hostname.toLowerCase();
    return LINE_MEDIA_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ? url.href : undefined;
}
// Decrypted E2EE media comes back as an untyped File, so infer the type from magic bytes.
// `ftyp` marks any MP4-family container (M4A audio too), so it only maps to a
// concrete type when the message type says which one it is.
function sniffMimeType(data, contentType) {
    const hex = Array.from(data.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
    if (hex.startsWith('ffd8ff'))
        return 'image/jpeg';
    if (hex.startsWith('89504e47'))
        return 'image/png';
    if (hex.startsWith('47494638'))
        return 'image/gif';
    if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250')
        return 'image/webp';
    if (hex.startsWith('25504446'))
        return 'application/pdf';
    if (hex.slice(8, 16) === '66747970') {
        if (contentType === 'AUDIO' || contentType === '3')
            return 'audio/mp4';
        if (contentType === 'VIDEO' || contentType === '2')
            return 'video/mp4';
    }
    return 'application/octet-stream';
}
function wrapError(error, code) {
    if (error instanceof LineError || error instanceof MissingDependencyError)
        return error;
    const message = error instanceof Error ? error.message : String(error);
    return new LineError(code, message);
}
function isE2EEUnavailableError(message) {
    return /E2EE|e2ee|KeyNotFound|saveE2EE/.test(message);
}
function requiresEncryption(message) {
    return /RETRY_ENCRYPT|can not send using plain mode|cannot send using plain mode/i.test(message);
}
// An idle long-poll returning zero bytes is normal, but the vendored Thrift reader
// throws "Invalid response buffer <>" (empty brackets = empty body). Match only that
// empty case so the poll loop continues; a non-empty malformed buffer still propagates.
function isEmptyLongPollError(message) {
    return /Invalid response buffer <>/.test(message);
}
// Writes to stderr so partial-result degradation stays visible without
// corrupting the JSON the CLI prints to stdout.
function warnDegraded(action, error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[line] could not ${action}: ${message}`);
}
function mapChatType(rawType) {
    if (rawType === 'GROUP' || rawType === 0)
        return 'group';
    if (rawType === 'ROOM' || rawType === 1)
        return 'room';
    if (rawType === 'PEER' || rawType === 2)
        return 'user';
    return 'square';
}
function getDefaultDevice() {
    return 'ANDROIDSECONDARY';
}
function lineStorageDir() {
    const dir = join(getConfigDir(), 'line-storage');
    mkdirSync(dir, { recursive: true });
    return dir;
}
function sessionCache(mid, authToken) {
    return new SessionCache(join(lineStorageDir(), `${mid}.cache.json`), authToken);
}
// Per-account stores stay isolated: blindly cloning default.json would copy another
// account's E2EE private keys into this account's file. E2EE key material is migrated
// explicitly via migrateOwnE2EEKeys after login resolves the account MID.
function createStorage(linejs, accountId) {
    const dir = lineStorageDir();
    const fileName = accountId ? `${accountId}.json` : 'default.json';
    return new linejs.FileStorage(join(dir, fileName));
}
export class LineClient {
    client = null;
    channelTokens = new WeakMap();
    credManager;
    constructor(credManager) {
        this.credManager = credManager ?? new LineCredentialManager();
    }
    // A hooks.json beside injected credentials runs in addition to the shared hook.
    runHook(event) {
        return runPreSendHook(event, { configDir: this.credManager.configDir });
    }
    async loginWithQR(options) {
        try {
            const device = options.device ?? getDefaultDevice();
            const linejs = await loadLinejs();
            const storage = createStorage(linejs);
            const client = await linejs.loginWithQR({
                onReceiveQRUrl: (url) => options.onQRUrl(url),
                onPincodeRequest: (pin) => options.onPincode(pin),
            }, { device, storage });
            this.client = client;
            const profile = await client.base.talk.getProfile();
            await this.persistAccountE2EEKeys(client, profile.mid);
            const now = new Date().toISOString();
            await this.credManager.setAccount({
                account_id: profile.mid,
                auth_token: client.authToken,
                device,
                display_name: profile.displayName,
                created_at: now,
                updated_at: now,
            });
            return {
                authenticated: true,
                account_id: profile.mid,
                display_name: profile.displayName,
                device,
            };
        }
        catch (error) {
            throw wrapError(error, 'login_qr_failed');
        }
    }
    async loginWithEmail(options) {
        try {
            const device = options.device ?? getDefaultDevice();
            const linejs = await loadLinejs();
            const storage = createStorage(linejs);
            const client = await linejs.loginWithPassword({
                email: options.email,
                password: options.password,
                e2ee: true,
                onPincodeRequest: (pin) => options.onPincode(pin),
            }, { device, storage });
            this.client = client;
            const profile = await client.base.talk.getProfile();
            await this.persistAccountE2EEKeys(client, profile.mid);
            const now = new Date().toISOString();
            await this.credManager.setAccount({
                account_id: profile.mid,
                auth_token: client.authToken,
                device,
                display_name: profile.displayName,
                created_at: now,
                updated_at: now,
            });
            return {
                authenticated: true,
                account_id: profile.mid,
                display_name: profile.displayName,
                device,
            };
        }
        catch (error) {
            throw wrapError(error, 'login_email_failed');
        }
    }
    async login(credentials) {
        try {
            let creds = credentials;
            if (!creds) {
                const account = await this.credManager.getAccount();
                if (!account) {
                    throw new LineError('not_authenticated', 'No account found. Call loginWithQR() or loginWithEmail() first.');
                }
                creds = account;
            }
            const device = creds.device ?? getDefaultDevice();
            const linejs = await loadLinejs();
            const storage = createStorage(linejs, creds.account_id);
            const cache = sessionCache(creds.account_id, creds.auth_token);
            const restored = restoreSessionFromCache(linejs, cache, storage, creds, device);
            if (restored) {
                this.client = restored;
            }
            else {
                this.client = await linejs.loginWithAuthToken(creds.auth_token, { device, storage });
                cacheProfile(cache, this.client.base.profile);
            }
            await this.repairSelfE2EEKey(this.client, creds.account_id);
            return this;
        }
        catch (error) {
            throw wrapError(error, 'login_failed');
        }
    }
    // A fresh QR/email login writes E2EE keys into the shared default store. Copy only
    // this account's verified key material into its isolated per-account store so token
    // logins (which read the per-account store) can later encrypt for E2EE chats.
    async persistAccountE2EEKeys(client, mid) {
        try {
            const advertised = await client.base.talk.getE2EEPublicKeys().catch(() => undefined);
            const target = createStorage(await loadLinejs(), mid);
            // A new login issues a new auth token; cached channel tokens belong to the old one.
            // Best effort on its own: a failed removal must not skip the key migration below.
            try {
                sessionCache(mid, '').clear();
            }
            catch (error) {
                warnDegraded('clear session cache', error);
            }
            await migrateOwnE2EEKeys(client.base.storage, target, mid, advertised);
        }
        catch (error) {
            warnDegraded('persist account E2EE keys', error);
        }
    }
    // Token sessions don't perform an E2EE handshake, so getE2EESelfKeyData can't find
    // a key under the account MID even when the keyId-addressed key already exists in
    // storage. Promote it to the MID address, trusting only server-advertised keyIds.
    async repairSelfE2EEKey(client, mid) {
        try {
            // Nothing to repair once the MID-addressed key exists; skip the server round trip.
            if (await hasSelfKeyForMid(client.base.storage, mid))
                return;
            const advertised = await client.base.talk.getE2EEPublicKeys().catch(() => undefined);
            await ensureSelfKeyForMid(client.base.storage, mid, advertised);
        }
        catch (error) {
            warnDegraded('repair self E2EE key', error);
        }
    }
    async getProfile() {
        try {
            const profile = await this.ensureClient().base.talk.getProfile();
            return {
                mid: profile.mid,
                display_name: profile.displayName,
                status_message: profile.statusMessage || undefined,
                picture_url: profile.picturePath ? `https://profile.line-scdn.net${profile.picturePath}` : undefined,
            };
        }
        catch (error) {
            throw wrapError(error, 'get_profile_failed');
        }
    }
    async getFriends() {
        try {
            const client = this.ensureClient();
            const friendMids = await client.base.talk.getAllContactIds();
            if (!friendMids?.length)
                return [];
            const contacts = await client.base.talk.getContacts({ mids: friendMids });
            return (contacts ?? []).map((contact) => ({
                mid: contact.mid,
                display_name: contact.displayName,
                status_message: contact.statusMessage || undefined,
                picture_url: contact.picturePath ? `https://profile.line-scdn.net${contact.picturePath}` : undefined,
            }));
        }
        catch (error) {
            throw wrapError(error, 'get_friends_failed');
        }
    }
    async getChats(options) {
        try {
            const client = this.ensureClient();
            const raw = options?.limit ?? 50;
            const limit = Number.isFinite(raw) && raw > 0 ? raw : 50;
            const seen = new Set();
            const results = [];
            const [boxes, joinedChats] = await Promise.all([
                client.base.talk.getMessageBoxes({
                    messageBoxListRequest: {
                        messageBoxCountLimit: limit,
                        lastMessagesPerMessageBoxCount: 0,
                    },
                    syncReason: 'INTERNAL',
                }),
                client.fetchJoinedChats().catch((error) => {
                    warnDegraded('fetch joined group/room chats', error);
                    return [];
                }),
            ]);
            for (const chat of joinedChats) {
                if (seen.has(chat.mid))
                    continue;
                seen.add(chat.mid);
                const memberMids = chat.raw.extra?.groupExtra?.memberMids;
                results.push({
                    chat_id: chat.mid,
                    type: mapChatType(chat.raw.type),
                    display_name: chat.name,
                    member_count: memberMids ? Object.keys(memberMids).length : undefined,
                });
            }
            const messageBoxes = boxes?.messageBoxes ?? [];
            const userMids = messageBoxes.filter((box) => box.midType === 'USER' && !seen.has(box.id)).map((box) => box.id);
            const groupMids = messageBoxes.filter((box) => box.midType !== 'USER' && !seen.has(box.id)).map((box) => box.id);
            const nameMap = new Map();
            if (userMids.length > 0) {
                try {
                    const contacts = await client.base.talk.getContacts({ mids: userMids });
                    for (const c of contacts ?? []) {
                        nameMap.set(c.mid, { name: c.displayName, type: 'user' });
                    }
                }
                catch (error) {
                    warnDegraded('resolve user display names', error);
                }
            }
            if (groupMids.length > 0) {
                try {
                    const { chats } = await client.base.talk.getChats({ chatMids: groupMids });
                    for (const c of chats ?? []) {
                        const memberMids = c.extra?.groupExtra?.memberMids;
                        nameMap.set(c.chatMid, {
                            name: c.chatName ?? c.chatMid,
                            type: mapChatType(c.type),
                            memberCount: memberMids ? Object.keys(memberMids).length : undefined,
                        });
                    }
                }
                catch (error) {
                    warnDegraded('resolve group/room names', error);
                }
            }
            for (const box of messageBoxes) {
                if (seen.has(box.id))
                    continue;
                seen.add(box.id);
                const info = nameMap.get(box.id);
                results.push({
                    chat_id: box.id,
                    type: info?.type ?? (box.midType === 'USER' ? 'user' : 'group'),
                    display_name: info?.name ?? box.id,
                    member_count: info?.memberCount,
                });
            }
            return results;
        }
        catch (error) {
            throw wrapError(error, 'get_chats_failed');
        }
    }
    async getMessages(chatId, options) {
        try {
            const client = this.ensureClient();
            const messages = await this.fetchRecentMessages(client, chatId, options?.count ?? 20);
            const authorNames = await this.resolveAuthorNames(client, messages);
            return await Promise.all(messages.map(async (msg) => {
                const { text, decryptionError } = await this.decryptMessageText(client, msg);
                const authorId = String(msg.from ?? '');
                const authorName = authorNames.get(authorId);
                const replyTo = getReplyToMessageId(msg);
                return {
                    message_id: String(msg.id),
                    chat_id: chatId,
                    author_id: authorId,
                    ...(authorName && { author_name: authorName }),
                    text,
                    ...(decryptionError && { decryption_error: decryptionError }),
                    content_type: String(msg.contentType ?? 'NONE'),
                    ...(replyTo && { reply_to_message_id: replyTo }),
                    sent_at: new Date(Number(msg.createdTime)).toISOString(),
                };
            }));
        }
        catch (error) {
            throw wrapError(error, 'get_messages_failed');
        }
    }
    // Downloads image/video/audio/file messages from the last `count` messages, or only
    // the given message IDs (which must fall inside that window). Letter-Sealing media is
    // fetched from OBS and decrypted with the per-message key material; plain media is
    // fetched from its DOWNLOAD_URL or talk/m/<messageId>. Results are yielded one at a
    // time, oldest first, so callers can save each attachment before the next is fetched
    // instead of holding the whole batch in memory. Per-message failures are yielded as
    // errors, not thrown.
    async *downloadMessageMedia(chatId, options) {
        const client = this.ensureClient();
        let messages;
        try {
            messages = await this.fetchRecentMessages(client, chatId, options?.count ?? 50);
        }
        catch (error) {
            throw wrapError(error, 'get_messages_failed');
        }
        const wanted = options?.messageIds?.length ? new Set(options.messageIds) : null;
        const targets = messages.filter((msg) => wanted ? wanted.has(String(msg.id)) : MEDIA_CONTENT_TYPES.has(String(msg.contentType)));
        if (wanted) {
            const found = new Set(targets.map((msg) => String(msg.id)));
            const missing = [...wanted].filter((id) => !found.has(id));
            if (missing.length) {
                throw new LineError('message_not_found', `Not among the last ${messages.length} messages: ${missing.join(', ')}. Increase --count.`);
            }
        }
        // Oldest first, so numbered file names follow the chat's order.
        for (const msg of [...targets].reverse()) {
            const messageId = String(msg.id);
            const contentType = String(msg.contentType ?? 'NONE');
            let result;
            try {
                if (!MEDIA_CONTENT_TYPES.has(contentType)) {
                    throw new LineError('not_media', `Message ${messageId} is ${contentType}, not a media message`);
                }
                result = { message_id: messageId, content_type: contentType, ...(await this.fetchMessageMedia(client, msg)) };
            }
            catch (error) {
                result = { message_id: messageId, error: error instanceof Error ? error.message : String(error) };
            }
            yield result;
        }
    }
    async fetchMessageMedia(client, msg) {
        if (isEncryptedChunkMessage(msg)) {
            const file = await client.base.obs.downloadMediaByE2EE(normalizeE2EEMetadata(msg));
            if (!file)
                throw new LineError('download_failed', `Message ${String(msg.id)} has no encrypted payload`);
            const data = new Uint8Array(await file.arrayBuffer());
            const fileName = file.name && file.name !== 'undefined' ? file.name : undefined;
            return { data, mimeType: sniffMimeType(data, String(msg.contentType)), ...(fileName && { fileName }) };
        }
        const messageId = String(msg.id);
        const metadata = (msg.contentMetadata ?? {});
        // Like TalkMessage.getData, prefer the message's own URL. It is sender-supplied, so it
        // gets no LINE auth headers, must point at a LINE media host, and may not redirect
        // (a redirect could lead anywhere, including services on the local network).
        const downloadUrl = lineMediaUrl(metadata.DOWNLOAD_URL);
        const { data, contentType } = downloadUrl
            ? await this.fetchMedia(client, downloadUrl, {}, { redirect: 'error' })
            : await this.obsDownload(client, `talk/m/${messageId}`, client.base.request.getHeader('GET'));
        const fileName = metadata.FILE_NAME ??
            (FILE_CONTENT_TYPES.has(String(msg.contentType))
                ? (await client.base.obs.getMessageObsMetadata({ messageId })).name
                : undefined);
        return {
            data,
            mimeType: contentType.startsWith('application/octet')
                ? sniffMimeType(data, String(msg.contentType))
                : contentType,
            ...(fileName && { fileName }),
        };
    }
    // getPreviousMessagesV2WithRequest pages backward from endMessageId. A
    // messageId:0 sentinel returns nothing; the max int64 id acts as "from the
    // latest message" and works for any chat regardless of message-box position.
    async fetchRecentMessages(client, chatId, count) {
        const serverTime = await client.base.talk.getServerTime();
        const rawMessages = await client.base.talk.getPreviousMessagesV2WithRequest({
            request: {
                messageBoxId: chatId,
                endMessageId: {
                    deliveredTime: BigInt(serverTime),
                    messageId: MAX_MESSAGE_ID,
                },
                messagesCount: count,
            },
        });
        return (rawMessages ?? []);
    }
    // getPreviousMessagesV2WithRequest returns Letter-Sealing messages as encrypted
    // chunks with null text, so they must be decrypted with the same path streamEvents
    // uses. Plain messages already carry text and skip decryption.
    async decryptMessageText(client, msg) {
        if (!isEncryptedChunkMessage(msg)) {
            return { text: msg.text || null };
        }
        try {
            const decrypted = await client.base.e2ee.decryptE2EEMessage(normalizeE2EEMetadata(msg));
            return { text: decrypted.text ?? null };
        }
        catch (error) {
            return { text: null, decryptionError: getDecryptionError(error) };
        }
    }
    // getContacts doesn't return the current user, so self-authored messages need
    // getProfile separately. Lookups degrade to bare MIDs rather than failing.
    async resolveAuthorNames(client, messages) {
        const names = new Map();
        const authorMids = [...new Set(messages.map((m) => String(m.from ?? '')).filter((mid) => mid.length > 0))];
        if (authorMids.length === 0)
            return names;
        const selfMid = client.base.profile?.mid;
        const contactMids = authorMids.filter((mid) => mid !== selfMid);
        if (contactMids.length > 0) {
            try {
                const contacts = await client.base.talk.getContacts({ mids: contactMids });
                for (const contact of contacts ?? []) {
                    if (contact.displayName)
                        names.set(contact.mid, contact.displayName);
                }
            }
            catch (error) {
                warnDegraded('resolve message author names', error);
            }
        }
        const selfName = client.base.profile?.displayName;
        if (selfMid && selfName && authorMids.includes(selfMid))
            names.set(selfMid, selfName);
        if (selfMid && authorMids.includes(selfMid) && !names.has(selfMid)) {
            try {
                const profile = await client.base.talk.getProfile();
                if (profile.displayName)
                    names.set(selfMid, profile.displayName);
            }
            catch (error) {
                warnDegraded('resolve own display name', error);
            }
        }
        return names;
    }
    // replyTo sends a quoted reply. LINE keeps the reply relation (relatedMessageId,
    // messageRelationType REPLY) outside the encrypted chunks, so replies work the same
    // in Letter Sealing chats and in the plain-text fallback.
    async sendMessage(chatId, text, options) {
        // Validate input before the login check, so a bad reply ID fails the same way
        // whether or not the client is connected.
        const replyTo = options?.replyTo !== undefined ? assertMessageId(options.replyTo, 'reply target') : undefined;
        // Check the connection first so a closed client never runs the hook; hook denials stay outside the
        // transport error wrapper below.
        const client = this.ensureClient();
        await this.runHook({
            version: 1,
            platform: 'line',
            account: client.base.profile?.mid,
            action: replyTo ? 'reply' : 'send',
            target: { id: chatId, threadId: replyTo },
            text,
        });
        try {
            const relation = replyTo ? { relatedMessageId: replyTo } : {};
            let sent;
            try {
                sent = await client.base.talk.sendMessage({ to: chatId, text, e2ee: true, ...relation });
            }
            catch (e2eeError) {
                const msg = e2eeError instanceof Error ? e2eeError.message : String(e2eeError);
                if (!isE2EEUnavailableError(msg))
                    throw e2eeError;
                try {
                    sent = await client.base.talk.sendMessage({ to: chatId, text, e2ee: false, ...relation });
                }
                catch (plainError) {
                    const plainMsg = plainError instanceof Error ? plainError.message : String(plainError);
                    // Some chats force Letter Sealing and reject plain mode. This session
                    // authenticated via auth token and has no local E2EE private key, so it
                    // cannot encrypt. Surface a clear error and keep the original cause.
                    if (requiresEncryption(plainMsg)) {
                        throw new LineError('e2ee_required', `This chat requires end-to-end encryption (Letter Sealing), which this auth-token session cannot provide. Original error: ${msg}`);
                    }
                    throw plainError;
                }
            }
            return {
                success: true,
                chat_id: chatId,
                message_id: String(sent.id),
                sent_at: new Date(Number(sent.createdTime)).toISOString(),
            };
        }
        catch (error) {
            throw wrapError(error, 'send_message_failed');
        }
    }
    // Drives the vendor polling generator (talk.sync()) instead of Client.listen().
    // Client.listen() uses a LEGY HTTP/2 push connection (duplex:'half' streaming
    // fetch) that yields zero bytes under Bun and dies immediately, so no events
    // ever arrive (evex-dev/linejs#117). The upstream "fix" (linejs#134, v2.7.0+)
    // only adds an undici+allowH2 path for Node.js and explicitly skips Bun
    // ("Bun" in globalThis -> return false), falling back to Bun's native fetch,
    // which still can't stream duplex:'half' HTTP/2 (oven-sh/bun#30342, #31881).
    // Polling works on every runtime. Messages are normalized like Client.listen().
    async *streamEvents(signal) {
        const client = this.ensureClient();
        const polling = client.base.createPolling();
        const selfMid = client.base.profile?.mid;
        for await (const op of polling._listenTalkEvents({
            signal,
            onError: (error) => {
                const message = error instanceof Error ? error.message : String(error);
                if (isEmptyLongPollError(message))
                    return;
                throw error instanceof Error ? error : new Error(message);
            },
        })) {
            yield { kind: 'event', op };
            if (op.type === 'SEND_MESSAGE' || op.type === 'RECEIVE_MESSAGE') {
                // Plain messages already carry their text and must skip decryption, same
                // as the history path (decryptMessageText). Force-decrypting a plain op
                // returns an object without `.text`, silently dropping the message to
                // null text with no decryption_error — indistinguishable from an empty
                // message downstream.
                //
                // A single undecryptable message must not kill the stream: the failing
                // op stays in the sync window and would be re-fetched every poll, causing
                // an endless decrypt-fail -> reconnect loop. Fall back to the raw op and
                // surface the message with null text, since its text is unreadable.
                let raw = op.message;
                let decrypted = true;
                let decryptionError;
                if (isEncryptedChunkMessage(op.message)) {
                    try {
                        raw = await client.base.e2ee.decryptE2EEMessage(normalizeE2EEMetadata(op.message));
                    }
                    catch (error) {
                        raw = op.message;
                        decrypted = false;
                        decryptionError = getDecryptionError(error);
                    }
                }
                decryptionError ??= getUndecryptableMessageError(raw);
                yield {
                    kind: 'message',
                    message: {
                        raw,
                        to: { id: raw.to },
                        from: { id: raw.from },
                        isMyMessage: selfMid === raw.from,
                        text: decrypted ? (raw.text ?? null) : null,
                        ...(decryptionError && { decryption_error: decryptionError }),
                    },
                };
            }
        }
    }
    async getPosts(chatId, options) {
        try {
            const count = options?.count ?? 20;
            const posts = [];
            let cursor = {};
            // Stops on count, an empty page, a missing cursor, or a cursor that doesn't advance.
            while (posts.length < count) {
                const result = await this.timelineGet(`${NOTE_API}/post/list.json`, { homeId: chatId, sourceType: 'TALKROOM', ...cursor });
                const feeds = result.feeds ?? [];
                for (const feed of feeds) {
                    if (feed.post)
                        posts.push(mapPost(feed.post, chatId));
                }
                const next = result.scrollInfo;
                if (feeds.length === 0 || !next?.postId)
                    break;
                const nextCursor = { postId: String(next.postId), updatedTime: String(next.updatedTime ?? '') };
                if (nextCursor.postId === cursor.postId)
                    break;
                cursor = nextCursor;
            }
            return posts.slice(0, count);
        }
        catch (error) {
            throw wrapError(error, 'get_posts_failed');
        }
    }
    async getPost(chatId, postId) {
        try {
            const result = await this.timelineGet(`${NOTE_API}/post/get.json`, {
                homeId: chatId,
                postId,
                sourceType: 'TALKROOM',
            });
            if (!result.feed?.post)
                throw new LineError('post_not_found', `Post ${postId} not found in ${chatId}`);
            return mapPost(result.feed.post, chatId);
        }
        catch (error) {
            throw wrapError(error, 'get_post_failed');
        }
    }
    async getAlbums(chatId) {
        try {
            const result = await this.timelineGet(`${ALBUM_API}/albums`, { homeId: chatId });
            return (result.items ?? []).map((album) => mapAlbum(album, chatId));
        }
        catch (error) {
            throw wrapError(error, 'get_albums_failed');
        }
    }
    async getAlbumPhotos(chatId, albumId) {
        try {
            const result = await this.timelineGet(`${ALBUM_API}/photos/${encodeURIComponent(albumId)}`, { homeId: chatId });
            return (result.items ?? []).map(mapAlbumPhoto);
        }
        catch (error) {
            throw wrapError(error, 'get_album_photos_failed');
        }
    }
    async downloadAlbumPhoto(chatId, albumId, objectId) {
        try {
            const client = this.ensureClient();
            return await this.withChannelToken(client, ALBUM_CHANNEL_ID, (token) => this.obsDownload(client, `album/a/${objectId}`, {
                ...client.base.request.getHeader('GET'),
                'x-line-album': albumId,
                'x-line-mid': chatId,
                'x-line-channeltoken': token,
            }));
        }
        catch (error) {
            throw wrapError(error, 'download_failed');
        }
    }
    async downloadPostMedia(media) {
        try {
            const client = this.ensureClient();
            return await this.obsDownload(client, `${media.service_name}/${media.obs_namespace}/${media.object_id}`, client.base.request.getHeader('GET'));
        }
        catch (error) {
            throw wrapError(error, 'download_failed');
        }
    }
    async timelineGet(path, params) {
        const client = this.ensureClient();
        const query = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '')));
        return await this.withChannelToken(client, TIMELINE_CHANNEL_ID, async (token) => {
            const response = await client.base.fetch(`https://${client.base.request.endpoint}${path}?${query}`, {
                headers: timelineHeaders(client, token),
            });
            if (AUTH_REJECTED_STATUSES.has(response.status))
                throw channelTokenRejected(`LINE ${path}`, response.status);
            // Post IDs exceed Number.MAX_SAFE_INTEGER; keep unquoted ones exact instead of rounding them.
            const body = parseJsonPreservingIntegers(await response.text());
            if (AUTH_REJECTED_STATUSES.has(Number(body.code)))
                throw channelTokenRejected(`LINE ${path}`, body.code);
            if (body.code !== 0 || !body.result) {
                throw new LineError('timeline_request_failed', `LINE ${path} failed: ${body.code} ${body.message ?? ''}`.trim());
            }
            return body.result;
        });
    }
    // Only a token read from the disk cache may be stale server-side, so only that one is
    // re-issued (once) on an auth rejection; a token this session just issued being
    // rejected means the request itself is wrong.
    // `client` is the session that started the request; token lookup and the retry stay on
    // it even if login() swaps this.client meanwhile, so one request never mixes accounts.
    async withChannelToken(client, channelId, run) {
        const state = await this.getChannelToken(client, channelId);
        try {
            return await run(state.token);
        }
        catch (error) {
            if (!state.fromCache || !(error instanceof LineError) || error.code !== 'channel_token_rejected')
                throw error;
            return await run((await this.getChannelToken(client, channelId, { replacing: state.token })).token);
        }
    }
    // Tokens are kept per session (login() can swap this.client) as in-flight promises, so
    // concurrent requests share one approval; a rejected approval is dropped so the next
    // call retries. Across commands they come from the on-disk session cache. `replacing`
    // re-issues a rejected token; concurrent rejections of the same token share one
    // replacement instead of each issuing their own.
    getChannelToken(client, channelId, options) {
        let tokens = this.channelTokens.get(client);
        if (!tokens) {
            tokens = new Map();
            this.channelTokens.set(client, tokens);
        }
        const sessionTokens = tokens;
        const keys = options?.replacing === undefined ? [channelId] : [channelId, `${channelId}:replacing:${options.replacing}`];
        const pending = sessionTokens.get(keys[keys.length - 1]);
        if (pending) {
            return pending.then((state) => {
                if (state.expiresAt === undefined || Date.now() < state.expiresAt)
                    return state;
                if (sessionTokens.get(channelId) === pending)
                    sessionTokens.delete(channelId);
                return this.getChannelToken(client, channelId);
            });
        }
        const entry = this.loadOrIssueChannelToken(client, channelId, options?.replacing !== undefined);
        for (const key of keys)
            sessionTokens.set(key, entry);
        entry.catch(() => {
            for (const key of keys)
                if (sessionTokens.get(key) === entry)
                    sessionTokens.delete(key);
        });
        return entry;
    }
    async loadOrIssueChannelToken(client, channelId, fresh) {
        const mid = client.base.profile?.mid;
        const cache = mid && client.base.authToken ? sessionCache(mid, client.base.authToken) : undefined;
        const key = `channelToken:${channelId}`;
        if (!fresh) {
            const cached = cache?.read(key);
            if (cached)
                return { ...cached, fromCache: true };
        }
        const issued = await client.base.channel.approveChannelAndIssueChannelToken({ channelId });
        const expiresAt = expirationToMs(issued.expiration);
        const state = {
            token: issued.channelAccessToken,
            fromCache: false,
            ...(expiresAt && { expiresAt }),
        };
        cache?.write(key, { token: state.token, ...(expiresAt && { expiresAt }) }, { expiresAt });
        return state;
    }
    obsDownload(client, obsPath, headers) {
        return this.fetchMedia(client, `${OBS_ORIGIN}/r/${obsPath}`, headers);
    }
    async fetchMedia(client, url, headers, init) {
        const response = await client.base.fetch(url, { headers, ...init });
        if (headers['x-line-channeltoken'] && AUTH_REJECTED_STATUSES.has(response.status)) {
            throw channelTokenRejected('LINE media download', response.status);
        }
        if (!response.ok) {
            throw new LineError('download_failed', `LINE media download failed with HTTP ${response.status}`);
        }
        return {
            data: new Uint8Array(await response.arrayBuffer()),
            contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        };
    }
    close() {
        this.client = null;
    }
    ensureClient() {
        if (!this.client) {
            throw new LineError('not_connected', 'Not connected. Call login() first.');
        }
        return this.client;
    }
}
// LINE marks quoted replies with messageRelationType REPLY (3); other relations
// (FORWARD, AUTO_REPLY, SUBORDINATE) also set relatedMessageId but are not replies.
export function getReplyToMessageId(raw) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    const { relatedMessageId, messageRelationType } = raw;
    if (relatedMessageId === undefined || relatedMessageId === null || relatedMessageId === '')
        return undefined;
    if (messageRelationType !== 'REPLY' && messageRelationType !== 3)
        return undefined;
    return String(relatedMessageId);
}
function getUndecryptableMessageError(raw) {
    if (!isEncryptedChunkMessage(raw) || hasPlainText(raw))
        return undefined;
    return {
        code: 'missing_e2ee_key',
        message: 'LINE message is encrypted with Letter Sealing, but this session has no saved E2EE key material.',
    };
}
function getDecryptionError(error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
        code: /NoE2EEKey|E2EE Key has not been saved|saveE2EE/i.test(message) ? 'missing_e2ee_key' : 'decrypt_failed',
        message,
    };
}
function hasPlainText(raw) {
    if (!raw || typeof raw !== 'object')
        return false;
    const text = raw.text;
    return typeof text === 'string' && text.length > 0;
}
function isEncryptedChunkMessage(raw) {
    if (!raw || typeof raw !== 'object')
        return false;
    const message = raw;
    if (!Array.isArray(message.chunks) || message.chunks.length === 0)
        return false;
    return hasE2EEMetadata(message.contentMetadata) || hasE2EEMetadata(message.metadata);
}
// decryptE2EEMessage reads messageObj.contentMetadata.e2eeVersion unconditionally.
// History messages from getPreviousMessagesV2WithRequest may carry E2EE metadata
// only under `metadata`, which would crash the decryptor on undefined.e2eeVersion.
function normalizeE2EEMetadata(msg) {
    const m = msg;
    if (hasE2EEMetadata(m.contentMetadata))
        return msg;
    if (!hasE2EEMetadata(m.metadata))
        return msg;
    return { ...msg, contentMetadata: m.metadata };
}
function hasE2EEMetadata(raw) {
    if (!raw || typeof raw !== 'object')
        return false;
    const metadata = raw;
    return metadata.e2eeMark !== undefined || metadata.e2eeVersion !== undefined;
}
function toIso(epochMs) {
    const ms = Number(epochMs);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}
function toOptionalNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}
function mapPost(post, chatId) {
    const authorName = post.userInfo?.nickname;
    return {
        post_id: String(post.postInfo?.postId ?? ''),
        chat_id: chatId,
        author_id: post.userInfo?.writerMid ?? post.userInfo?.mid ?? '',
        ...(authorName && { author_name: authorName }),
        text: post.contents?.text ?? '',
        media: (post.contents?.media ?? [])
            .filter((m) => m.objectId)
            .map((m) => ({
            type: m.type ?? 'PHOTO',
            object_id: m.objectId,
            service_name: m.serviceName ?? 'privnote',
            obs_namespace: m.obsNamespace ?? 'post',
            ...(toOptionalNumber(m.width) && { width: toOptionalNumber(m.width) }),
            ...(toOptionalNumber(m.height) && { height: toOptionalNumber(m.height) }),
        })),
        created_at: toIso(post.postInfo?.createdTime),
    };
}
function mapAlbum(album, chatId) {
    return {
        album_id: String(album.id ?? ''),
        chat_id: chatId,
        title: album.title ?? '',
        // Unknown stays unknown: a missing count must not read as a confirmed empty album.
        ...(isCount(album.photoCount) && { photo_count: Number(album.photoCount) }),
        owner_id: album.owner?.mid ?? '',
        created_at: toIso(album.created),
        updated_at: toIso(album.lastPosted ?? album.created),
    };
}
function isCount(value) {
    if (typeof value !== 'number' && typeof value !== 'string')
        return false;
    if (typeof value === 'string' && !/^\d+$/.test(value))
        return false;
    return Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}
function mapAlbumPhoto(photo) {
    return {
        photo_id: String(photo.id ?? ''),
        object_id: photo.oid ?? '',
        owner_id: photo.owner?.mid ?? '',
        ...(toOptionalNumber(photo.width) && { width: toOptionalNumber(photo.width) }),
        ...(toOptionalNumber(photo.height) && { height: toOptionalNumber(photo.height) }),
        created_at: toIso(photo.created),
    };
}
//# sourceMappingURL=client.js.map