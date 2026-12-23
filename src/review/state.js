// What a self review remembers about a branch between rounds: what was
// reviewed last, the findings and the rulings on them. It lives in the
// ignored .buildbeat/ of this checkout and nowhere else; without it the next
// review is simply a first one.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION = 1;

export function slugOf(branch) {
  const name = branch ?? "detached";
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "branch"}-${hash}`;
}

const ignored = (repoRoot, path) => {
  try {
    execFileSync("git", ["-C", repoRoot, "check-ignore", "--quiet", path], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// The directory of this branch's reviews. The two directories BuildBeat writes
// to each get a .gitignore of their own, so nothing in them ever shows up as a
// change: the project's rules may be missing, or not be on every branch.
export function stateDir(repoRoot, branch) {
  for (const name of ["runtime", "worktrees"]) {
    const home = join(repoRoot, ".buildbeat", name);
    mkdirSync(home, { recursive: true });
    const rules = join(home, ".gitignore");
    if (!existsSync(rules) || !ignored(repoRoot, `.buildbeat/${name}/x`)) {
      appendFileSync(rules, "\n*\n", "utf8");
    }
  }
  const dir = join(repoRoot, ".buildbeat", "runtime", "self-review", slugOf(branch));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function read(path) {
  if (!existsSync(path)) {
    return null;
  }
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value?.version === VERSION ? value : null;
  } catch {
    return null;
  }
}

function write(path, value) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...value, version: VERSION }, null, 2)}\n`, "utf8");
  renameSync(`${path}.tmp`, path);
}

export function readState(dir) {
  const state = read(join(dir, "state.json"));
  return state && [state.items, state.rounds, state.files].every(Array.isArray) ? state : null;
}

export const writeState = (dir, state) => write(join(dir, "state.json"), state);

// The test command this branch was given, and the code it last passed on:
// { command, label, base, tree, ms }. Kept apart from the findings, so a review
// that failed for want of a working tool does not cost another test run.
export const readTests = (dir) => read(join(dir, "tests-passed.json"));
export const writeTests = (dir, tests) => write(join(dir, "tests-passed.json"), tests);

export const openItems = (state) => state.items.filter((item) => item.status === "open");

// How many reviews in a row, up to the last one, left something to fix.
export function blockedInARow(state) {
  let count = 0;
  for (const round of [...state.rounds].reverse()) {
    if (round.open === 0) {
      break;
    }
    count += 1;
  }
  return count;
}
