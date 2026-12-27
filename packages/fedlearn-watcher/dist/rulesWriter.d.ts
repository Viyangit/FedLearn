import type { LocalAdapter } from "fedlearn-core";
export declare function writeFedlearnGeneratedMdcSync(workspaceRoot: string, adapter: LocalAdapter, recentUserMessages: string[], styleGuide?: string, sharingEnabled?: boolean): void;
/**
 * Remove the shared wording text from an existing generated rule, leaving the rest of the file.
 * Used by `style reset` and `style disable` so a deleted or opted-out profile is not left behind
 * in the file Cursor reads.
 */
export declare function clearSharedWordingSync(workspaceRoot: string): boolean;
