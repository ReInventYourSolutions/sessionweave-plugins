/** `permissions`: whether Cockpit approval was on; a resume must not turn it on again. Absent in older files (treat as off). */
export interface PersistedState {
    remote_session_id: string;
    reclaim_token: string;
    permissions?: boolean;
}
export interface StateOptions {
    home?: string;
}
export interface Config {
    brokerUrl: string;
    accountToken: string;
}
export interface ConfigFile {
    broker_url?: string;
    account_token?: string;
}
export declare class ConfigError extends Error {
    constructor(message: string);
}
/** `~/.sessionweave/remote/<runtime>/<conversationId>.json`, or null when absent or unreadable. */
export declare function loadState(runtime: string, conversationId: string, opts?: StateOptions): PersistedState | null;
export declare function saveState(runtime: string, conversationId: string, state: PersistedState, opts?: StateOptions): void;
/** Forget a conversation's state (remote control was switched off on purpose). Missing file is fine. */
export declare function clearState(runtime: string, conversationId: string, opts?: StateOptions): void;
export declare function configPath(opts?: StateOptions): string;
/** Written by the skill setup: `{broker_url, account_token}`, mode 0600. */
export declare function saveConfig(cfg: ConfigFile, opts?: StateOptions): void;
/** SW_URL / SW_ACCOUNT_TOKEN win over the config file. Error messages never include secrets. */
export declare function loadConfig(opts?: StateOptions & {
    env?: Record<string, string | undefined>;
}): Config;
