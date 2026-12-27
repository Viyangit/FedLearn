import path from "node:path";
import {
  reconcileGeneratedWordingRules,
  approveStyleWords,
  loadStyleProfile,
  renderStylePreview,
  resetStyleProfile,
  setStyleEnabled,
  styleStorePath,
  summarizeStyle,
  unapproveStyleWords
} from "fedlearn-core";
import { ensureGitignore } from "./gitignore.js";
import { clearSharedWordingSync } from "./rulesWriter.js";
import { findCursorStateDbPath } from "./findCursorStore.js";
import { CursorReader } from "./cursorReader.js";
import { FedLearnWatcherRun } from "./watcher.js";
import { findWorkspaceStateDbForFolder } from "./workspaceResolve.js";

type Command = "inspect" | "run" | "style";

function parseArgs(argv: string[]): {
  cmd: Command;
  workspaceRoot: string;
  userId: string;
  pollMs: number;
  dumpSample: boolean;
  json: boolean;
  styleAction: "show" | "preview" | "enable" | "disable" | "reset" | "approve" | "unapprove";
  styleWords: string[];
} {
  let cmd: Command = "run";
  let workspaceRoot = process.cwd();
  let userId = process.env.FEDLEARN_USER_ID ?? "fedlearn-watcher-user";
  let pollMs = 1500;
  let dumpSample = false;
  let json = false;
  let styleAction: "show" | "preview" | "enable" | "disable" | "reset" | "approve" | "unapprove" = "show";
  const styleWords: string[] = [];

  let i = 0;
  if (argv[0] === "inspect" || argv[0] === "run" || argv[0] === "style") {
    cmd = argv[0];
    i = 1;
  }
  if (cmd === "style" && argv[i] && !argv[i]!.startsWith("-")) {
    const action = argv[i]!;
    if (
      action === "preview" ||
      action === "enable" ||
      action === "disable" ||
      action === "reset" ||
      action === "approve" ||
      action === "unapprove"
    ) {
      styleAction = action;
      i += 1;
      if (action === "approve" || action === "unapprove") {
        while (i < argv.length && !argv[i]!.startsWith("-")) {
          styleWords.push(argv[i]!);
          i += 1;
        }
      }
    }
  }

  for (; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === "--workspace-root" && argv[i + 1]) {
      workspaceRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (t === "--user-id" && argv[i + 1]) {
      userId = argv[i + 1];
      i += 1;
    } else if (t === "--poll-ms" && argv[i + 1]) {
      pollMs = Math.max(500, Number.parseInt(argv[i + 1], 10) || 1500);
      i += 1;
    } else if (t === "--dump-sample") {
      dumpSample = true;
    } else if (t === "--json") {
      json = true;
    }
  }

  return { cmd, workspaceRoot, userId, pollMs, dumpSample, json, styleAction, styleWords };
}

/** Show, preview, opt in/out, approve words, or reset the local wording profile. */
export async function runStyle(args: {
  userId: string;
  workspaceRoot: string;
  json: boolean;
  action: "show" | "preview" | "enable" | "disable" | "reset" | "approve" | "unapprove";
  words: string[];
}): Promise<void> {
  const where = await styleStorePath();
  if (args.action === "reset") {
    await resetStyleProfile(args.userId);
    const cleared = clearSharedWordingSync(args.workspaceRoot);
    console.log(`Wording profile for ${args.userId} deleted (${where ?? "in-memory"}).`);
    if (cleared) console.log("Removed the shared wording text from .cursor/rules/fedlearn.generated.mdc.");
    return;
  }
  if (args.action === "enable" || args.action === "disable") {
    const profile = await setStyleEnabled(args.userId, args.action === "enable");
    if (!profile.enabled) clearSharedWordingSync(args.workspaceRoot);
    console.log(
      profile.enabled
        ? "Wording collection is on. Preview with `fedlearn style preview`, then approve words before they are shared."
        : "Wording collection and sharing are off. The local profile was kept; run `fedlearn style reset` to delete it."
    );
    return;
  }
  if (args.action === "approve" || args.action === "unapprove") {
    if (args.words.length === 0) throw new Error(`${args.action} needs at least one word`);
    const profile =
      args.action === "approve"
        ? await approveStyleWords(args.userId, args.words)
        : await unapproveStyleWords(args.userId, args.words);
    console.log(`Approved words: ${profile.approvedWords.join(", ") || "(none)"}`);
    return;
  }
  const profile = await loadStyleProfile(args.userId);
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          userId: args.userId,
          store: where,
          enabled: profile.enabled,
          approvedWords: profile.approvedWords,
          ...summarizeStyle(profile)
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`userId: ${args.userId}`);
  console.log(`store: ${where ?? "(in-memory)"}`);
  console.log("");
  console.log(renderStylePreview(profile));
}

export function runInspect(workspaceRoot: string, dumpSample = false): void {
  const globalPath = findCursorStateDbPath();
  const workspacePath = findWorkspaceStateDbForFolder(workspaceRoot);

  console.log(`workspaceRoot: ${workspaceRoot}`);
  console.log(`global state.vscdb: ${globalPath ?? "(not found)"}`);
  console.log(
    `workspace state.vscdb: ${workspacePath ?? "(no workspaceStorage entry for this folder — open it in Cursor once)"}`
  );

  if (!globalPath && !workspacePath) {
    console.error("Neither global nor workspace Cursor DB resolved.");
    process.exitCode = 1;
    return;
  }

  const reader = new CursorReader({
    globalPath,
    workspacePath
  });

  console.log("");
  console.log(reader.inspectOverview());
  console.log("");

  const turns = reader.extractAllTurns();
  const users = turns.filter((t) => t.role === "user").length;
  const assistants = turns.filter((t) => t.role === "assistant").length;
  console.log(`Extracted turns (merged): ${turns.length} (user=${users}, assistant=${assistants})`);
  console.log(
    "(Composer path uses aiService.generations; assistant lines may be FedLearn placeholders unless Cursor persists real replies.)"
  );

  if (dumpSample && turns.length > 0) {
    console.log("\nSample (first 4 turns):");
    for (const t of turns.slice(0, 4)) {
      const snip =
        t.content.length > 120 ? `${t.content.slice(0, 117)}…` : t.content;
      console.log(`  [${t.role}] ${t.sessionHint} @${t.timestamp}: ${snip}`);
    }
  }

  reader.close();
}

export function runWatchCli(args: {
  workspaceRoot: string;
  userId: string;
  pollMs: number;
}): void {
  ensureGitignore(args.workspaceRoot);

  const w = new FedLearnWatcherRun({
    userId: args.userId,
    workspaceRoot: args.workspaceRoot,
    pollMs: args.pollMs,
    onLearned: ({ pairs }) => {
      if (pairs > 0) {
        process.stdout.write(`\r[FedLearn watcher] learned ${pairs} pair(s) this poll`.padEnd(72, " "));
      }
    }
  });

  console.log(
    `[fedlearn-watcher] userId=${args.userId} workspace=${args.workspaceRoot} poll=${args.pollMs}ms\n` +
      "Chat in Cursor normally. Stop with Ctrl+C.\n"
  );

  w.start();

  const stop = () => {
    w.stop();
    console.log("\n[fedlearn-watcher] stopped.");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export function main(argv: string[]): void {
  const parsed = parseArgs(argv);
  void reconcileGeneratedWordingRules(parsed.workspaceRoot, parsed.userId)
    .catch((e) => {
      console.error("[fedlearn-watcher] rules cleanup:", e instanceof Error ? e.message : e);
    })
    .then(() => dispatch(parsed));
}

function dispatch(parsed: ReturnType<typeof parseArgs>): void {
  const { cmd, workspaceRoot, userId, pollMs, dumpSample, json, styleAction, styleWords } = parsed;

  if (cmd === "style") {
    runStyle({ userId, workspaceRoot, json, action: styleAction, words: styleWords }).catch((e) => {
      console.error("[fedlearn-watcher] style:", e instanceof Error ? e.message : e);
      process.exitCode = 1;
    });
    return;
  }

  if (cmd === "inspect") {
    runInspect(workspaceRoot, dumpSample);
    return;
  }

  runWatchCli({ workspaceRoot, userId, pollMs });
}
