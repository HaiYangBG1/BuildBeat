// The requirement a self review is held against: an issue, read with the
// user's own `gh`, or a file. BuildBeat opens no connection itself.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

const MAX_TEXT = 24 * 1024;
const ISSUE_URL = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/;

// The issue a branch name carries: fix/issue-12-title, or 12-title, the name
// GitHub gives a branch created from an issue.
export function issueOfBranch(branch) {
  return /(?:^|[/_-])issues?[-_/]?(\d+)(?!\d)/i.exec(branch ?? "")?.[1] ?? /^(\d+)-/.exec(branch ?? "")?.[1] ?? null;
}

function readIssue(repoRoot, name) {
  const url = ISSUE_URL.exec(name);
  const short = /^(?:([^/\s#]+\/[^/\s#]+))?#?(\d+)$/.exec(name);
  if (!url && !short) {
    return null;
  }
  const target = url ? [name] : [short[2], ...(short[1] ? ["--repo", short[1]] : [])];
  const issue = JSON.parse(
    execFileSync("gh", ["issue", "view", ...target, "--json", "title,body,url"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  return goalOf({ ref: issue.url, name: issue.url, title: String(issue.title ?? ""), body: issue.body });
}

// `digest` tells whether it still asks for the same: ticking a box in it is
// progress, not another requirement. `cut`: the reviewer sees only the start.
function goalOf({ ref, name, title, body }) {
  const full = String(body ?? "").replaceAll("\r\n", "\n").trim();
  const cut = full.length > MAX_TEXT;
  const asked = `${title}\n${full}`.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[[xX]\]/gm, "$1[ ]").replace(/\s+/g, " ").trim();
  return { ref, name, title, text: cut ? `${full.slice(0, MAX_TEXT)}\n(cut here)` : full, cut, digest: createHash("sha256").update(asked, "utf8").digest("hex") };
}

// Returns { goal } or { goal: null, problem }. A requirement that was asked
// for and cannot be read is an error; one remembered from the last round or
// guessed from the branch name is only worth a note. `ref` finds the same
// requirement again from anywhere.
export function readGoal({ repoRoot, issue = null, remembered = null, branch = null }) {
  const name = issue ?? remembered?.ref ?? issueOfBranch(branch);
  if (!name) {
    return { goal: null };
  }
  const file = resolve(name);
  if ((issue || remembered) && existsSync(file) && statSync(file).isFile()) {
    return { goal: goalOf({ ref: file, name: basename(file), title: "", body: readFileSync(file, "utf8") }) };
  }
  let problem = `${name} is neither an issue (12, owner/repo#12, a URL) nor a file`;
  try {
    const goal = readIssue(repoRoot, name);
    if (goal) {
      return { goal };
    }
  } catch (error) {
    const said = String(error.stderr ?? "").trim().split("\n")[0];
    problem = `issue ${name} could not be read: ${error.code === "ENOENT" ? "gh is not installed" : said || error.message}`;
  }
  if (issue) {
    throw new Error(`--issue: ${problem}; its text can also be given as a file`);
  }
  return { goal: remembered, problem };
}
