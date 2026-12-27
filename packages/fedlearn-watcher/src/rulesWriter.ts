import * as fs from "node:fs";
import * as path from "node:path";
import type { LocalAdapter } from "fedlearn-core";
import { adaptivePct, sessionLabel } from "fedlearn-core";
import { extractStyleHints } from "./styleHints.js";

export function writeFedlearnGeneratedMdcSync(
  workspaceRoot: string,
  adapter: LocalAdapter,
  recentUserMessages: string[],
  styleGuide = "",
  sharingEnabled = false
): void {
  const rulesDir = path.join(workspaceRoot, ".cursor", "rules");
  fs.mkdirSync(rulesDir, { recursive: true });

  const outPath = path.join(rulesDir, "fedlearn.generated.mdc");

  const summary = adapter.memorySummary();
  const sessions = summary.sessionsRetained;
  const pct = adaptivePct(sessions);
  const label = sessionLabel(sessions);

  const hints = sharingEnabled ? extractStyleHints(recentUserMessages) : [];
  const hintsBlock = !sharingEnabled
    ? "- (Conversation-pattern hints are off until wording sharing is enabled.)"
    : hints.length > 0
      ? hints.map((h) => `- ${h}`).join("\n")
      : "- (Not enough recent user messages to infer patterns yet.)";

  const wordingBlock =
    styleGuide.trim().length > 0
      ? styleGuide
      : "- (Wording sharing is off. Opt in with `fedlearn style enable`, then approve words with `fedlearn style approve <word>`.)";

  const body = `# FedLearn — Auto-generated context

> **Source:** Patterns **observed from recent Cursor chat messages** and a local wording profile, not adapter weights.

## Conversation pattern hints

${hintsBlock}

## The user's wording

${wordingBlock}

## FedLearn local metrics (sessions / budget bookkeeping)

- User id: \`${summary.userId}\`
- ${label}
- Pattern coverage (sigmoid gauge): ${pct.toFixed(2)}%
- Privacy budget: ${summary.consumedEpsilon.toFixed(4)}ε / ${summary.totalEpsilon.toFixed(2)}ε consumed
- Rank: ${summary.autoAdjustedRankLabel}
`;

  const header = `---
description: FedLearn personalization (conversation-pattern observation; auto-generated — do not hand-edit expecting persistence)
alwaysApply: true
---

`;

  fs.writeFileSync(outPath, header + body, "utf8");
}

/**
 * Remove the shared wording text from an existing generated rule, leaving the rest of the file.
 * Used by `style reset` and `style disable` so a deleted or opted-out profile is not left behind
 * in the file Cursor reads.
 */
export function clearSharedWordingSync(workspaceRoot: string): boolean {
  const outPath = path.join(workspaceRoot, ".cursor", "rules", "fedlearn.generated.mdc");
  if (!fs.existsSync(outPath)) return false;
  const current = fs.readFileSync(outPath, "utf8");
  const start = current.indexOf("## The user's wording");
  const end = current.indexOf("## FedLearn local metrics");
  if (start < 0 || end < 0 || end <= start) return false;
  const replacement =
    "## The user's wording\n\n- (Wording sharing is off.)\n\n";
  fs.writeFileSync(outPath, current.slice(0, start) + replacement + current.slice(end), "utf8");
  return true;
}
