// Whether a work can go up for merge (WORK-CHECK-READY): `buildbeat check
// --work <ID> --ready` answers from what a commit carries, so a pre-push
// hook or the project's CI gets an exit code. Real incident: a session
// pushed and opened a pull request three minutes after its review stopped
// for the person's decision, with nothing approved and no records
// committed; the project's own CI check failed, and the pull request sat
// unnoticed for five hours after the session had ended.
//
// Ready means: the latest decision on a review of the work approved it; the
// approved commit is the commit checked, or the commits after it change
// only the work's own folder; that commit carries the approval, its run
// record and the work.md that was approved. Undecided P0/P1 findings need
// no second look: an approval is refused while any is open, and a later
// review runs on a later commit, which the second rule already catches.
// Ready is not permission to merge, push or release.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

function git(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function tryGit(repoRoot, args) {
  try {
    return git(repoRoot, args);
  } catch {
    return null;
  }
}

const sha256 = (text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

function jsonlRows(text) {
  const rows = [];
  for (const line of (text ?? "").split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A torn or hand-edited line is not a decision.
    }
  }
  return rows;
}

const short = (sha) => sha.slice(0, 7);

// { ready, reason } for one work at one commit. `reason` is one line: what
// is missing and the next step when not ready, what was found when ready.
export function workReadiness(repoRoot, workId, { head = "HEAD", repoLabel = "." } = {}) {
  const resolved = tryGit(repoRoot, ["rev-parse", "--verify", `${head}^{commit}`])?.trim();
  if (!resolved) {
    throw new Error(`${head} is not a commit in this repository`);
  }
  const folder = `delivery/work/${workId}`;
  const at = (path) => tryGit(repoRoot, ["show", `${resolved}:${folder}/${path}`]);
  const review = `buildbeat review --repo ${repoLabel} --work ${workId}`;
  const notReady = (reason) => ({ ready: false, head: resolved, reason });

  const description = at("work.md");
  if (description === null) {
    return notReady(`${short(resolved)} has no ${folder}/work.md`);
  }
  // The latest decision on a review; an acceptance or a close is not one.
  const decided = jsonlRows(at("decisions.jsonl")).filter((row) => typeof row.run === "string");
  const latest = decided.at(-1);
  if (!latest) {
    return notReady(`${short(resolved)} carries no approved review of ${workId}; ${review}, then have a person approve it and commit the records`);
  }
  if (latest.decision !== "approved" || typeof latest.subject?.candidate !== "string") {
    return notReady(`the latest decision on ${workId} at ${short(resolved)} is ${latest.decision} (${latest.run}); fix it in a new commit and ${review}`);
  }
  const candidate = latest.subject.candidate;
  if (tryGit(repoRoot, ["cat-file", "-e", `${candidate}^{commit}`]) === null) {
    return notReady(`approved commit ${short(candidate)} is not in this repository; fetch it, or ${review}`);
  }
  if (candidate !== resolved) {
    if (tryGit(repoRoot, ["merge-base", "--is-ancestor", candidate, resolved]) === null) {
      return notReady(`${short(resolved)} does not contain approved commit ${short(candidate)} (${latest.run}); ${review}`);
    }
    const changed = git(repoRoot, ["diff", "--name-only", "--no-renames", "-z", candidate, resolved])
      .split("\0")
      .filter(Boolean);
    const outside = changed.filter((path) => !path.startsWith(`${folder}/`));
    if (outside.length > 0) {
      return notReady(`${short(resolved)} changes ${outside.length} file(s) outside ${folder}/ after approved commit ${short(candidate)} (${latest.run}), e.g. ${outside[0]}; ${review}`);
    }
  }
  if (sha256(description) !== latest.subject.planDigest) {
    return notReady(`work.md at ${short(resolved)} is not the one approved in ${latest.run}; accept it again and ${review}`);
  }
  if (at(`runs/${latest.run}/run-record.json`) === null) {
    return notReady(`${short(resolved)} does not carry ${folder}/runs/${latest.run}/run-record.json; commit the review records of ${workId}`);
  }
  // Records the checkout has but HEAD does not: a decision made since,
  // findings, a run record. Only when the commit checked is the checkout's.
  const checkout = tryGit(repoRoot, ["rev-parse", "HEAD"])?.trim();
  if (checkout === resolved) {
    const dirty = git(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all", "--", folder])
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3));
    if (dirty.length > 0) {
      return notReady(`${dirty.length} record file(s) of ${workId} are not committed, e.g. ${dirty[0]}; commit them`);
    }
  }
  const reviewed = latest.reviewed === false ? "verified, not reviewed" : "reviewed";
  return {
    ready: true,
    head: resolved,
    candidate,
    run: latest.run,
    reason: `${workId} approved ${short(candidate)} (${latest.run}, ${reviewed}) by ${latest.by ?? "?"}; records committed at ${short(resolved)}`,
  };
}
