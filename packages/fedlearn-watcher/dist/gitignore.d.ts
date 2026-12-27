/** Local-only FedLearn files; the wording profile and generated rule contain the user's own words. */
export declare const FEDLEARN_GITIGNORE_ENTRIES: string[];
/**
 * Append any missing FedLearn entries to the workspace .gitignore (never rewrite the whole file).
 */
export declare function ensureGitignore(workspaceRoot: string): void;
