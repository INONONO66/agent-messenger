import type { Operation as LineOperation } from '@jsr/evex__linejs-types';
import { LineCredentialManager } from './credential-manager.js';
import type { LineAccountCredentials, LineAlbum, LineAlbumPhoto, LineChat, LineDevice, LineDecryptionError, LineFriend, LineLoginResult, LineMessage, LineMessageMedia, LineMessageMediaError, LinePost, LinePostMedia, LineProfile, LineSendResult } from './types.js';
export interface LineRawMessage {
    raw: {
        id: unknown;
        contentType?: unknown;
        contentMetadata?: unknown;
        createdTime?: unknown;
        toType?: unknown;
        to?: unknown;
        from?: unknown;
        text?: unknown;
        chunks?: unknown;
        metadata?: unknown;
        relatedMessageId?: unknown;
        messageRelationType?: unknown;
    };
    to: {
        id: unknown;
    };
    from: {
        id: unknown;
    };
    isMyMessage: boolean;
    text: string | null;
    decryption_error?: LineDecryptionError;
}
export type LineRawEvent = {
    kind: 'message';
    message: LineRawMessage;
} | {
    kind: 'event';
    op: LineOperation;
};
export declare class LineClient {
    private client;
    private channelTokens;
    private credManager;
    constructor(credManager?: LineCredentialManager);
    private runHook;
    loginWithQR(options: {
        device?: LineDevice;
        onQRUrl: (url: string) => void;
        onPincode: (pin: string) => void;
    }): Promise<LineLoginResult>;
    loginWithEmail(options: {
        email: string;
        password: string;
        device?: LineDevice;
        onPincode: (pin: string) => void;
    }): Promise<LineLoginResult>;
    login(credentials?: LineAccountCredentials): Promise<this>;
    private persistAccountE2EEKeys;
    private repairSelfE2EEKey;
    getProfile(): Promise<LineProfile>;
    getFriends(): Promise<LineFriend[]>;
    getChats(options?: {
        limit?: number;
    }): Promise<LineChat[]>;
    getMessages(chatId: string, options?: {
        count?: number;
    }): Promise<LineMessage[]>;
    downloadMessageMedia(chatId: string, options?: {
        messageIds?: string[];
        count?: number;
    }): AsyncGenerator<LineMessageMedia | LineMessageMediaError>;
    private fetchMessageMedia;
    private fetchRecentMessages;
    private decryptMessageText;
    private resolveAuthorNames;
    sendMessage(chatId: string, text: string, options?: {
        replyTo?: string;
    }): Promise<LineSendResult>;
    streamEvents(signal: AbortSignal): AsyncGenerator<LineRawEvent, void, unknown>;
    getPosts(chatId: string, options?: {
        count?: number;
    }): Promise<LinePost[]>;
    getPost(chatId: string, postId: string): Promise<LinePost>;
    getAlbums(chatId: string): Promise<LineAlbum[]>;
    getAlbumPhotos(chatId: string, albumId: string): Promise<LineAlbumPhoto[]>;
    downloadAlbumPhoto(chatId: string, albumId: string, objectId: string): Promise<{
        data: Uint8Array;
        contentType: string;
    }>;
    downloadPostMedia(media: LinePostMedia): Promise<{
        data: Uint8Array;
        contentType: string;
    }>;
    private timelineGet;
    private withChannelToken;
    private getChannelToken;
    private loadOrIssueChannelToken;
    private obsDownload;
    private fetchMedia;
    close(): void;
    private ensureClient;
}
export declare function getReplyToMessageId(raw: unknown): string | undefined;
//# sourceMappingURL=client.d.ts.map