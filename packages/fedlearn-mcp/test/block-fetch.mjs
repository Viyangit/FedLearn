// Preloaded into the MCP server child process (`node --import`): blocks every fetch call and
// records attempts in FEDLEARN_FETCH_MARKER so tests can prove zero network egress.
import fs from "node:fs";

globalThis.fetch = async (...args) => {
  const marker = process.env.FEDLEARN_FETCH_MARKER;
  if (marker) {
    fs.appendFileSync(marker, `${String(args[0])}\n`);
  }
  throw new Error("network egress blocked by test harness");
};
