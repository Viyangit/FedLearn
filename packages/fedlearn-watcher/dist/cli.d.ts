/** Show (or reset) the local wording profile used for the rules file and MCP context. */
export declare function runStyle(args: {
    userId: string;
    json: boolean;
    reset: boolean;
}): Promise<void>;
export declare function runInspect(workspaceRoot: string, dumpSample?: boolean): void;
export declare function runWatchCli(args: {
    workspaceRoot: string;
    userId: string;
    pollMs: number;
}): void;
export declare function main(argv: string[]): void;
