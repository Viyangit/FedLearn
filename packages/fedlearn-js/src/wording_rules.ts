/**
 * Startup cleanup for `.cursor/rules/fedlearn.generated.mdc`.
 *
 * Older FedLearn versions wrote example sentences, phrases and conversation-pattern hints into
 * that file. Cursor keeps applying the file until it is rewritten, so startup removes those
 * sections when sharing is off or the file still uses the old wording format.
 */

import { loadStyleProfile, renderStyleGuide } from "./style_profile.js";

export const GENERATED_RULE_RELATIVE = ".cursor/rules/fedlearn.generated.mdc";

const HINTS_HEADING = "## Conversation pattern hints";
const WORDING_HEADING = "## The user's wording";
const METRICS_HEADING = "## FedLearn local metrics";

const HINTS_OFF = "- (Conversation-pattern hints are off until wording sharing is enabled.)";
const WORDING_OFF =
  "- (Wording sharing is off. Opt in with `fedlearn style enable`, then approve words with `fedlearn style approve <word>`.)";

/** Markers that only the pre-opt-in wording section contained. */
const OLD_WORDING_MARKERS = [
  "Example sentences in their voice",
  "never uploaded",
  "Phrases they repeat",
  "How they open messages",
  "Words they use often",
  "Learned locally from"
];

type NodeProcess = { versions?: { node?: string } };

function isNode(): boolean {
  return !!(globalThis as { process?: NodeProcess }).process?.versions?.node;
}

export function wordingSectionIsOldFormat(markdown: string): boolean {
  const start = markdown.indexOf(WORDING_HEADING);
  if (start < 0) return false;
  const end = markdown.indexOf(METRICS_HEADING, start);
  const section = end > start ? markdown.slice(start, end) : markdown.slice(start);
  return OLD_WORDING_MARKERS.some((marker) => section.includes(marker)) || /^\s*>\s+\S/m.test(section);
}

function replaceSection(markdown: string, heading: string, nextHeading: string, body: string): string {
  const start = markdown.indexOf(heading);
  const end = markdown.indexOf(nextHeading, start + heading.length);
  if (start < 0 || end < 0) return markdown;
  return `${markdown.slice(0, start)}${heading}\n\n${body}\n\n${markdown.slice(end)}`;
}

/**
 * If the generated rule exists and sharing is off, or the wording section uses the old format,
 * rewrite those sections. Returns true when the file changed.
 */
export async function reconcileGeneratedWordingRules(
  workspaceRoot: string,
  userId: string
): Promise<boolean> {
  if (!isNode()) return false;
  // @ts-ignore dynamic import only resolved at node runtime
  const fs = await import("node:fs/promises");
  // @ts-ignore dynamic import only resolved at node runtime
  const path = await import("node:path");
  const file = path.join(workspaceRoot, GENERATED_RULE_RELATIVE);
  let current: string;
  try {
    current = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return false;
    throw err;
  }

  const profile = await loadStyleProfile(userId);
  const oldFormat = wordingSectionIsOldFormat(current);
  if (profile.enabled && !oldFormat) return false;

  let next = current;
  if (!profile.enabled) {
    next = replaceSection(next, HINTS_HEADING, WORDING_HEADING, HINTS_OFF);
    next = replaceSection(next, WORDING_HEADING, METRICS_HEADING, WORDING_OFF);
  } else if (oldFormat) {
    const guide = renderStyleGuide(profile);
    next = replaceSection(next, WORDING_HEADING, METRICS_HEADING, guide || WORDING_OFF);
  }
  if (next === current) return false;
  await fs.writeFile(file, next, "utf8");
  return true;
}
