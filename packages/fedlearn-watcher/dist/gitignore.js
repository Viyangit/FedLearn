import * as fs from "node:fs";
import * as path from "node:path";
/** Local-only FedLearn files; the wording profile and generated rule contain the user's own words. */
export const FEDLEARN_GITIGNORE_ENTRIES = [
    ".fedlearn/",
    ".fedlearn-style-profiles.json",
    ".cursor/rules/fedlearn.generated.mdc"
];
/**
 * Append any missing FedLearn entries to the workspace .gitignore (never rewrite the whole file).
 */
export function ensureGitignore(workspaceRoot) {
    const gitignorePath = path.join(workspaceRoot, ".gitignore");
    if (!fs.existsSync(gitignorePath)) {
        return;
    }
    const lines = new Set(fs
        .readFileSync(gitignorePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim()));
    const missing = FEDLEARN_GITIGNORE_ENTRIES.filter((e) => !lines.has(e));
    if (missing.length === 0) {
        return;
    }
    fs.appendFileSync(gitignorePath, `\n# FedLearn local state (never commit)\n${missing.join("\n")}\n`);
    console.log(`[FedLearn] Added ${missing.join(", ")} to .gitignore`);
}
