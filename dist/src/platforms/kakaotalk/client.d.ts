import { type AttachmentInput } from './attachment-router.js';
import { LocoSession } from './protocol/session.js';
import type { LocoPacket } from './protocol/types.js';
import { type KakaoChannelChat, type KakaoChat, type KakaoDeviceType, type KakaoKickList, type KakaoKickMemberResult, type KakaoLeaveChatResult, type KakaoMarkReadResult, type KakaoMember, type KakaoMemberSnapshot, type KakaoMemberSnapshotOptions, type KakaoMentionInput, type KakaoMessage, type KakaoMessagePage, type KakaoPartialMemberSnapshot, type KakaoProfile, type KakaoReadWatermarks, type KakaoReplyTarget, type KakaoSendResult, type KakaoWriteOptions, type KakaoTalkClientOptions, type KakaoTypingResult, type KakaoUnkickMemberResult } from './types.js';
export type KakaoSessionEvent = {
    type: 'connected';
    userId: string;
} | {
    type: 'disconnected';
} | {
    type: 'kicked';
    reason: string;
};
export type KakaoPushHandler = (packet: LocoPacket) => void;
export type KakaoSessionEventHandler = (event: KakaoSessionEvent) => void;
export type KakaoTalkResponseFailureKind = 'provider_rejection' | 'transient_or_unknown';
export type KakaoTalkResponseStatusSource = 'packet' | 'body';
export type KakaoTalkGetChatFailureReason = 'provider_rejection' | 'synthetic_connection_close' | 'chat_info_absent' | 'transport_or_unknown';
export declare class KakaoTalkError extends Error {
    code: string;
    readonly serverStatus?: number;
    readonly responseFailureKind?: KakaoTalkResponseFailureKind;
    readonly responseStatusSource?: KakaoTalkResponseStatusSource;
    readonly getChatFailureReason?: KakaoTalkGetChatFailureReason;
    constructor(message: string, code: string, options?: {
        cause?: unknown;
        serverStatus?: number;
        responseFailureKind?: KakaoTalkResponseFailureKind;
        responseStatusSource?: KakaoTalkResponseStatusSource;
        getChatFailureReason?: KakaoTalkGetChatFailureReason;
    });
}
export declare class KakaoTalkClient {
    private readonly options;
    private oauthToken;
    private userId;
    private deviceUuid;
    private deviceType;
    private storedAccount;
    private state;
    private initPromise;
    private closed;
    private nextMessageId;
    private pushHandlers;
    private sessionEventHandlers;
    private nameCache;
    private typingLinkIds;
    constructor(options?: KakaoTalkClientOptions);
    login(credentials?: {
        oauthToken: string;
        userId: string;
        deviceUuid?: string;
        deviceType?: KakaoDeviceType;
    }, accountId?: string): Promise<this>;
    private invalidAccessTokenMessage;
    getCredentials(): {
        oauthToken: string;
        userId: string;
        deviceUuid: string;
        deviceType: KakaoDeviceType;
    };
    private ensureAuth;
    private ensureSession;
    acquireSession(): Promise<LocoSession>;
    onPush(handler: KakaoPushHandler): () => void;
    onSessionEvent(handler: KakaoSessionEventHandler): () => void;
    isConnected(): boolean;
    private executeWithReconnect;
    private retryUncertainSend;
    private connect;
    private dispatchPush;
    private invalidateSession;
    private emitSessionEvent;
    getChats(options?: {
        all?: boolean;
        search?: string;
        resolveTitles?: boolean;
    }): Promise<KakaoChat[]>;
    /**
     * Fetch one chat directly by id via read-only CHATINFO.
     *
     * Unlike `getChats()`, this does not depend on the login-time snapshot or
     * LCHATLIST pagination, so a room first observed from a live push can be
     * resolved without interpreting protocol fields outside this SDK.
     * The returned chat type preserves numeric values and non-empty protocol
     * strings, including DirectChat, MultiChat, PlusChat, MemoChat, OM, and OD;
     * unknown non-empty strings are preserved for forward compatibility.
     */
    getChat(chatId: string): Promise<KakaoChat>;
    /**
     * Resolve the user-set room title via CHATINFO. Returns null on any error
     * (network, malformed response, or no TITLE meta present). Designed to be
     * fire-and-forget per chat — failures don't poison the whole `getChats` call.
     */
    getChatTitle(chatId: string): Promise<string | null>;
    private fetchChatTitle;
    /**
     * Fetch one forward-only, lossless history page after `from`.
     *
     * The page never keeps only the newest `count` entries. If the protocol
     * returns more entries than requested, the oldest entries are returned and
     * `complete` remains false so callers can continue from `next_cursor`.
     */
    getMessagePage(chatId: string, options?: {
        count?: number;
        from?: string;
    }): Promise<KakaoMessagePage>;
    getMessages(chatId: string, options?: {
        count?: number;
        from?: string;
    }): Promise<KakaoMessage[]>;
    /**
     * Member snapshot of a chat. By default it is read-only (CHATINFO + GETMEM, each
     * observed twice) and throws `get_member_snapshot_failed` unless the result is
     * confirmed complete. `allowPartial: true` returns a `complete: false` snapshot
     * with an `incomplete_reason` instead. `allowRoomEntry: true` lets an incomplete
     * read-only snapshot be completed through CHATONROOM member ids + MEMBER; CHATONROOM
     * enters the room and can advance the account's unread state.
     */
    getMemberSnapshot(chatId: string, options?: KakaoMemberSnapshotOptions & {
        allowPartial?: false;
    }): Promise<KakaoMemberSnapshot>;
    getMemberSnapshot(chatId: string, options: KakaoMemberSnapshotOptions): Promise<KakaoMemberSnapshot | KakaoPartialMemberSnapshot>;
    private readOnlyMemberSnapshot;
    private roomEntryMemberSnapshot;
    getMembers(chatId: string): Promise<KakaoMember[]>;
    getMembersByIds(chatId: string, userIds: string[]): Promise<KakaoMember[]>;
    sendMessage(chatId: string, text: string, options?: KakaoWriteOptions & {
        replyTo?: KakaoReplyTarget;
        mentions?: KakaoMentionInput[];
    }): Promise<KakaoSendResult>;
    sendTyping(chatId: string, opts?: {
        linkId?: string;
    }): Promise<KakaoTypingResult>;
    sendAttachment(chatId: string, data: Uint8Array | Buffer, filename: string, mimeType?: string): Promise<KakaoSendResult>;
    sendAttachment(chatId: string, attachments: ReadonlyArray<AttachmentInput>): Promise<KakaoSendResult>;
    private dispatchSingleAttachment;
    sendPhoto(chatId: string, photo: Uint8Array | Buffer, filename?: string): Promise<KakaoSendResult>;
    sendVideo(chatId: string, video: Uint8Array | Buffer, filename?: string): Promise<KakaoSendResult>;
    sendAudio(chatId: string, audio: Uint8Array | Buffer, filename?: string): Promise<KakaoSendResult>;
    sendFile(chatId: string, file: Uint8Array | Buffer, filename: string, mimeType?: string): Promise<KakaoSendResult>;
    sendMultiPhoto(chatId: string, photos: Array<{
        data: Uint8Array | Buffer;
        filename?: string;
    }>): Promise<KakaoSendResult>;
    private sendMediaViaLoco;
    /**
     * Advance the read watermark for `chatId` up to and including `logId`.
     * The caller decides open vs normal: pass `opts.linkId` for open chats
     * (오픈채팅) and omit it for normal chats. Open chats without a `linkId`
     * are rejected by the server with a non-zero `body.status` — this method
     * does not auto-detect.
     */
    markRead(chatId: string, logId: string, opts?: {
        linkId?: string;
    }): Promise<KakaoMarkReadResult>;
    /**
     * Per-member read watermarks for a chat, from CHATONROOM. Note that CHATONROOM
     * is the room-entry command: the server may clear the caller's own unread count
     * for this chat (see #315), so do not call it from passive polling. The server
     * returns watermarks only on the first CHATONROOM for a chat per LOCO session;
     * a repeat call throws `get_read_watermarks_failed`. Seed once, then apply
     * DECUNREAD `read` events (watermark only moves forward).
     */
    getReadWatermarks(chatId: string): Promise<KakaoReadWatermarks>;
    leaveChat(chatId: string): Promise<KakaoLeaveChatResult>;
    /**
     * Kick a member from an open chat (KICKMEM). This cannot be undone: the member
     * is removed and blocked from rejoining through the room's link until
     * `unkickMember` clears them from the kick list. Requires host or co-host
     * permission; the server reports a rejection as `success: false` with a
     * non-zero `status_code`. Throws `not_open_chat` for regular chats.
     */
    kickMember(chatId: string, userId: string): Promise<KakaoKickMemberResult>;
    /**
     * List members kicked from an open chat (KLSYNC). Kicked members cannot rejoin
     * through the room's link until removed with `unkickMember`.
     */
    getKickList(chatId: string): Promise<KakaoKickList>;
    /**
     * Remove a member from an open chat's kick list (KLDELITEM) so they can rejoin
     * through the room's link. This does not add them back to the room.
     */
    unkickMember(chatId: string, userId: string): Promise<KakaoUnkickMemberResult>;
    /**
     * Add a KakaoTalk Channel (pf.kakao.com/_xxxx) and return its 1:1 chat room (PlusChat).
     *
     * A channel room is not created with LOCO `CREATE`: the server rejects it (-405) for a
     * channel the account has not added, and for an added channel it creates a separate
     * DirectChat the channel never reads. Adding the channel (`friends/add`) makes the server
     * create the PlusChat and return its id as `friend.directChatId`; adding an already-added
     * channel returns the same room. Adding a channel subscribes the account to its messages,
     * as it does in the app.
     *
     * `channel` is the `_xxxx` id from the channel URL or the channel's numeric user ID. It is
     * always resolved through the public channel profile first, so a regular user's ID is
     * rejected instead of being added as a friend.
     */
    openChannelChat(channel: string): Promise<KakaoChannelChat>;
    private talkApiRequest;
    getProfile(): Promise<KakaoProfile>;
    close(): void;
    private resolveTypingLinkId;
    lookupAuthorName(chatId: string, authorId: number): string | null;
}
//# sourceMappingURL=client.d.ts.map