// Where the changes of a work are counted from (WORK-REVIEW-BASE). The start
// used to be the commit that last wrote work.md, or any commit `base:` named,
// so editing work.md or one line of config moved it past changes that then
// escaped the scope check and the reviewer. Now it is the commit that first
// added work.md, and code committed along with it counts too; `base:` can
// only count more, and what is already on the mainline is left out.

import { execFileSync, spawnSync } from "node:child_process";

function git(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// For questions Git answers "no" with a non-zero exit.
function ask(repoRoot, args) {
  try {
    return git(repoRoot, args).trim();
  } catch {
    return null;
  }
}

const isAncestor = (repoRoot, older, newer) =>
  ask(repoRoot, ["merge-base", "--is-ancestor", older, newer]) !== null;

// The branch finished work goes to: the remote's default branch as last
// fetched (a local copy of it may be behind), or, in a repository without a
// remote, its main or master. Null when neither can be told.
export function mainlineOf(repoRoot) {
  const remotes = git(repoRoot, ["remote"]).split("\n").filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  const prefix = remote ? `refs/remotes/${remote}/` : "refs/heads/";
  const declared = remote ? ask(repoRoot, ["symbolic-ref", "--quiet", `${prefix}HEAD`]) : null;
  const ref = [declared, `${prefix}main`, `${prefix}master`]
    .find((name) => name && ask(repoRoot, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) !== null);
  return ref ? { ref, remote, name: ref.replace(/^refs\/(heads|remotes)\//, "") } : null;
}

// A commit that holds the start with the mainline merged in: what the branch
// would be had the work changed nothing. It is an object in the repository's
// database and on no branch. Where the two conflict (a branch underneath
// against the mainline) it holds the conflict, so settling it counts as this
// work's change. Before Git 2.38 the mainline alone: branches underneath then
// count too.
function joined(repoRoot, start, merged) {
  const { status, stdout } = spawnSync("git", ["-C", repoRoot, "merge-tree", "--write-tree", "--no-messages", start, merged], { encoding: "utf8" });
  if (status !== 0 && status !== 1) {
    return merged;
  }
  return git(repoRoot, [
    "-c", "user.name=buildbeat", "-c", "user.email=buildbeat@localhost",
    "commit-tree", stdout.split("\n")[0], "-p", start, "-p", merged, "-m", "a work's start with the mainline merged in",
  ]).trim();
}

// Whether `to` changes anything outside `folder` since `from`.
const changesBeside = (repoRoot, folder, from, to) =>
  git(repoRoot, ["diff", "--name-only", "--no-renames", "-z", from, to])
    .split("\0")
    .some((path) => path && !path.startsWith(folder));

// Where works keep their records; anything else counts as code.
const RECORDS = "delivery/work/";

// Where the changes of `workId` in `commit` are counted from, or null when
// the commit does not hold its work.md:
//   base       the commit a review records
//   reference  the commit the change is compared with, for the scope check
//              and for the reviewer; not always an ancestor of `commit`
//   landed     the mainline's last commit in `commit`, when it came after the
//              start: a path that is the same there changes nothing
//   mainline   the name of that mainline
// `named` is the commit the work's `base:` names.
export function workStart({ repoRoot, workId, commit, named = null }) {
  const folder = `${RECORDS}${workId}/`;
  const first = git(repoRoot, ["rev-list", commit, "--", `${folder}work.md`]).trim().split("\n").at(-1);
  if (!first) {
    return null;
  }
  // Sessions do commit work.md together with the code (28 of 175 works in
  // six projects): that commit is then part of the change.
  const parent = ask(repoRoot, ["rev-parse", "--verify", "--quiet", `${first}^`]);
  const begin = parent && changesBeside(repoRoot, RECORDS, parent, first) ? parent : first;
  // A mainline that already holds the commit cannot tell what is new in it.
  const mainline = mainlineOf(repoRoot);
  const merged = mainline && !isAncestor(repoRoot, commit, mainline.ref)
    ? ask(repoRoot, ["merge-base", mainline.ref, commit])
    : null;
  if (named && !isAncestor(repoRoot, named, begin) && !(merged && isAncestor(repoRoot, named, merged))) {
    throw new Error(
      `base: ${named.slice(0, 7)} in ${folder}run-config.yaml would leave out changes of this work, which starts at ${first.slice(0, 7)}, the commit that first added its work.md; remove base:, or name a commit before that${merged ? ` or one already on ${mainline.name}${mainline.remote ? ` (if that is not the mainline: git remote set-head ${mainline.remote} --auto)` : ""}` : ""}`,
    );
  }
  const start = named ?? begin;
  if (!merged || isAncestor(repoRoot, merged, start)) {
    return { base: start, reference: start };
  }
  // Nothing underneath but the mainline: the change is what the branch adds
  // to it. On top of something else (another branch, other works described
  // first), what is under the start is not this work's change; and when that
  // holds code, the recorded range begins at the start to leave it out.
  const fork = ask(repoRoot, ["merge-base", start, merged]);
  const underneath = (folderLeftOut) => !fork || changesBeside(repoRoot, folderLeftOut, fork, start);
  return {
    base: underneath(RECORDS) ? start : merged,
    reference: underneath(folder) ? joined(repoRoot, start, merged) : merged,
    landed: merged,
    mainline: mainline.name,
  };
}

// Total added + deleted lines this work changes outside its own work folder
// (delivery/work/<workId>/). Binary files contribute 0. Returns null when Git
// cannot compute the diff (advisory only, never blocks a review).
export function workDiffLines({ repoRoot, reference, commit, workId, landed = null }) {
  try {
    const folder = `${RECORDS}${workId}/`;
    const landedPaths = landed
      ? new Set(
          git(repoRoot, ["diff", "--name-only", "--no-renames", "-z", landed, commit])
            .split("\0")
            .filter(Boolean),
        )
      : null;
    const raw = git(repoRoot, ["diff", "--numstat", "--no-renames", "-z", reference, commit]);
    let total = 0;
    for (const record of raw.split("\0")) {
      if (!record) continue;
      const [added, deleted, ...rest] = record.split("\t");
      const path = rest.join("\t");
      if (!path || path.startsWith(folder)) continue;
      if (landedPaths && !landedPaths.has(path)) continue;
      const add = Number(added);
      const del = Number(deleted);
      if (Number.isFinite(add) && Number.isFinite(del)) {
        total += add + del;
      }
    }
    return total;
  } catch {
    return null;
  }
}
