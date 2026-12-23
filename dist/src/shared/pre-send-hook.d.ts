export interface PreSendEvent {
    readonly version: 1;
    readonly platform: string;
    readonly action: string;
    readonly account?: string;
    readonly target: {
        readonly id: string;
        readonly threadId?: string;
        readonly kind?: string;
    };
    readonly text?: string;
    readonly files?: readonly string[];
    readonly richContent?: Readonly<Record<string, unknown>>;
}
export interface PreSendHookOptions {
    /**
     * Configuration directory of the credential manager the client was given. A `hooks.json` found there runs in
     * addition to the shared hook, never instead of it.
     */
    readonly configDir?: string;
}
export declare class PreSendDeniedError extends Error {
    readonly code = "PRE_SEND_DENIED";
    constructor(message: string);
}
/**
 * Collects every human-readable string inside a structured message payload (Slack blocks and attachments, Channel
 * Talk blocks and inline content) so text-only policies also see content that is not part of the plain text field.
 */
export declare function collectPayloadText(value: unknown): string[];
export declare function isPreSendHookConfigured(options?: PreSendHookOptions): Promise<boolean>;
export declare function runPreSendHook(event: PreSendEvent, options?: PreSendHookOptions): Promise<void>;
//# sourceMappingURL=pre-send-hook.d.ts.map