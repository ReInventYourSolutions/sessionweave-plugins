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
/** `~/.sessionweave/remote/<name>`: mode 0600, written whole or not at all. */
export declare function writePrivateFile(name: string, data: string | Uint8Array, opts?: StateOptions): void;
/**
 * Whether two URLs name the same broker: same scheme, host (any case), effective port and path, ignoring trailing `/`
 * and then one trailing `/mcp`. False when either is not an http(s) URL.
 */
export declare function sameBroker(a: string, b: string): boolean;
/**
 * SW_URL / SW_ACCOUNT_TOKEN win over the config file. The saved token is used only for the broker saved with it: with
 * SW_URL naming another one this throws. Error messages never include secrets.
 */
export declare function loadConfig(opts?: StateOptions & {
    env?: Record<string, string | undefined>;
}): Config;
