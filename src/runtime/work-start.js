// Where the changes of a work are counted from (WORK-REVIEW-BASE). The start
// used to be the commit that last wrote work.md, or any commit `base:` named,
// so editing work.md or one line of config moved it past changes that then
// escaped the scope check and the reviewer. Now it is the commit that first
// added work.md, and code committed along with it counts too; `base:` can
// only count more, and what is already on the mainline is left out.

import { execFileSync } from "node:child_process";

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
function mainlineOf(repoRoot) {
  const remotes = git(repoRoot, ["remote"]).split("\n").filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  const prefix = remote ? `refs/remotes/${remote}/` : "refs/heads/";
  const declared = remote ? ask(repoRoot, ["symbolic-ref", "--quiet", `${prefix}HEAD`]) : null;
  const ref = [declared, `${prefix}main`, `${prefix}master`]
    .find((name) => name && ask(repoRoot, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) !== null);
  return ref ? { ref, remote, name: ref.replace(/^refs\/(heads|remotes)\//, "") } : null;
}

const paths = (output) => output.split("\0").filter(Boolean);

// Paths that differ between two commits; a move counts on both sides.
const changed = (repoRoot, from, to) =>
  paths(git(repoRoot, ["diff", "--name-only", "--no-renames", "-z", from, to]));

// Where the changes of `workId` in `commit` are counted from, or null when
// the commit does not hold its work.md:
//   base    the commit a review records and shows its reviewer
//   scope   { from, except }: the paths that differ from `from`, other than
//           those in `except`, are this work's changes
//   leaves  the name of the mainline whose changes are left out, or null
// `named` is the commit the work's `base:` names.
export function workStart({ repoRoot, workId, commit, named = null }) {
  const folder = `delivery/work/${workId}/`;
  const first = git(repoRoot, ["rev-list", commit, "--", `${folder}work.md`]).trim().split("\n").at(-1);
  if (!first) {
    return null;
  }
  // Sessions do commit work.md together with the code (28 of 175 works in
  // six projects): that commit is then part of the change.
  const parent = ask(repoRoot, ["rev-parse", "--verify", "--quiet", `${first}^`]);
  const begin = parent && changed(repoRoot, parent, first).some((path) => !path.startsWith("delivery/work/"))
    ? parent
    : first;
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
  const from = (base, leaves) => ({ base, scope: { from: base, except: [] }, leaves });
  if (!merged || isAncestor(repoRoot, merged, start)) {
    return from(start, null);
  }
  if (isAncestor(repoRoot, start, merged)) {
    return from(merged, mainline.name);
  }
  // The mainline was merged into the branch after the work started there.
  // What differs from the mainline is this work's, except what a branch
  // underneath, not merged yet, changed before the work started and no commit
  // of the work touched since.
  const touched = new Set(paths(git(repoRoot, [
    "-c", "log.showSignature=false", "log", "--no-merges", "--format=", "--name-only", "--no-renames", "-z",
    `${start}..${commit}`, `^${merged}`,
  ])));
  const fork = ask(repoRoot, ["merge-base", start, merged]);
  const except = (fork ? changed(repoRoot, fork, start) : [])
    .filter((path) => !touched.has(path) && !path.startsWith(folder));
  // The reviewer is shown the difference from one commit: the mainline when
  // that shows only this work, else the start.
  const below = new Set(except);
  const mixed = except.length > 0 && changed(repoRoot, merged, commit).some((path) => below.has(path));
  return { base: mixed ? start : merged, scope: { from: merged, except }, leaves: mainline.name };
}
