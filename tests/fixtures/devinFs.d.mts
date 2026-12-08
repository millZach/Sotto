export declare const TRANSIENT_FS_ATTEMPTS: number
export declare const TRANSIENT_FS_DELAY_MS: number
export declare function isTransientFsError(error: unknown): boolean
export declare function isNotFoundError(error: unknown): boolean
export declare function pidAlive(pid: number): boolean
export declare function readTextWithRetry(file: string): Promise<string>
export declare function readOptionalLog(file: string): Promise<string>
export declare function writeJsonAtomic(file: string, value: unknown): Promise<void>
export declare function writeDevinControl(root: string, nativeId: string, value: Record<string, unknown>): Promise<void>
