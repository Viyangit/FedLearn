/** Show, preview, opt in/out, approve words, or reset the local wording profile. */
export declare function runStyle(args: {
    userId: string;
    workspaceRoot: string;
    json: boolean;
    action: "show" | "preview" | "enable" | "disable" | "reset" | "approve" | "unapprove";
    words: string[];
}): Promise<void>;
export declare function runInspect(workspaceRoot: string, dumpSample?: boolean): void;
export declare function runWatchCli(args: {
    workspaceRoot: string;
    userId: string;
    pollMs: number;
}): void;
export declare function main(argv: string[]): void;
