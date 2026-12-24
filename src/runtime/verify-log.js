// What to show of the log of a verify that failed. "verify failed (exit 1)"
// sent every session to look for the log by itself. The end of the output
// alone is not enough: in 135 real failures its last lines did not name the
// failing test in one of four.

import { existsSync, readFileSync } from "node:fs";

const NAMED = 10;
const OUT = 30;
const ERR = 10;
const WIDTH = 300;
// How common test runners and compilers start or mark the line that names
// what failed.
const NAMES_FAILURE = /^\s*(?:✖|✗|✘|×|not ok\b|(?:--- )?FAIL\b|FAILED\b|ERROR: |\S+: error TS\d+)|<<< (?:FAILURE|ERROR)!|\berror TS\d+:/;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const lines = (text) => text.replace(ANSI, "").split("\n").map((line) => line.trimEnd());
const end = (rows, count) => rows.slice(0, rows.findLastIndex((row) => row !== "") + 1).slice(-count);

// The lines of a step's log (evidence/collector.js) worth showing: those that
// name a failure further up, then the end of what the command printed.
export function failureLines(path) {
  if (!existsSync(path)) {
    return [];
  }
  const text = readFileSync(path, "utf8");
  const at = text.indexOf("--- stdout ---\n");
  const [out, err = ""] = text.slice(at === -1 ? 0 : at + "--- stdout ---\n".length).split("\n--- stderr ---\n");
  const [stdout, stderr] = [lines(out), lines(err)];
  const tail = [...end(stdout, OUT), ...end(stderr, ERR)];
  const shown = new Set(tail.map((row) => row.trim()));
  const named = [...new Set([...stdout, ...stderr].filter((row) => NAMES_FAILURE.test(row) && !shown.has(row.trim())))].slice(-NAMED);
  return [...named, ...(named.length > 0 ? ["..."] : []), ...tail].map((row) => row.slice(0, WIDTH));
}
