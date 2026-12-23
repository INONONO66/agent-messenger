import type { KakaoAccountCredentials, KakaoConfig, KakaoDeviceType } from './types.js';
export interface PendingLoginState {
    device_uuid: string;
    device_type: KakaoDeviceType;
    email: string;
    created_at: string;
}
export declare const CREDENTIALS_LOCK_TIMEOUT = "credentials_lock_timeout";
export declare class KakaoCredentialManager {
    private readonly lockTimeoutMs;
    private configDir;
    private credentialsPath;
    private lockPath;
    private pendingLoginPath;
    constructor(configDir?: string, lockTimeoutMs?: number);
    private withLock;
    load(): Promise<KakaoConfig>;
    save(config: KakaoConfig): Promise<void>;
    private write;
    getAccount(id?: string): Promise<KakaoAccountCredentials | null>;
    setAccount(account: KakaoAccountCredentials): Promise<void>;
    replaceAccountIfUnchanged(expected: KakaoAccountCredentials, next: KakaoAccountCredentials): Promise<boolean>;
    removeAccount(id: string): Promise<void>;
    listAccounts(): Promise<Array<KakaoAccountCredentials & {
        is_current: boolean;
    }>>;
    setCurrentAccount(id: string): Promise<void>;
    savePendingLogin(state: PendingLoginState): Promise<void>;
    loadPendingLogin(): Promise<PendingLoginState | null>;
    clearPendingLogin(): Promise<void>;
}
export { KakaoCredentialManager as CredentialManager };
//# sourceMappingURL=credential-manager.d.ts.map