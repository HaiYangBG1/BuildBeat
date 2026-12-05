// Whether a work can go up for merge (WORK-CHECK-READY): `buildbeat check
// --work <ID> --ready` answers from what a commit carries, so a pre-push
// hook or the project's CI gets an exit code. Real incident: a session
// pushed and opened a pull request three minutes after its review stopped
// for the person's decision, with nothing approved and no records
// committed; the project's own CI check failed, and the pull request sat
// unnoticed for five hours after the session had ended.
//
// Ready means: no review of the work waits for a decision; the latest
// decision on a review's final step approved it; the approved commit is the
// commit checked, or every commit after it changes only the work's own
// folder; the records (the approval, its run record, the approved work.md)
// are committed. Undecided P0/P1 findings need
// no second look: an approval is refused while any is open, and a later
// review runs on a later commit, which the second rule already catches.
// Ready is not permission to merge, push or release.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import { waitingReview } from "./decisions.js";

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

const short = (sha) => sha.slice(0, 7);

// The rows of a decisions file, or the number of the first line that is not
// a JSON object: a torn line could hide a later decision, so it is never
// skipped.
function decisionRows(text) {
  const rows = [];
  const lines = (text ?? "").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === "") continue;
    let row;
    try {
      row = JSON.parse(lines[index]);
    } catch {
      return { rows, badLine: index + 1 };
    }
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      return { rows, badLine: index + 1 };
    }
    rows.push(row);
  }
  return { rows, badLine: null };
}

// Paths that differ outside nothing but the records between `from` and
// `to`: the final trees compared (whatever a merge did, by hand or by
// rename detection, lands in `to`), plus every non-merge commit in between
// (a change made and undone again is still in what gets pushed). Submodule
// pointers count whatever diff.ignoreSubmodules says. Plain diffs only: no
// merge is redone, so the answer needs no write access and does not depend
// on the Git version or on merge drivers. A clean merge (CI's merge preview
// of a pull request) adds nothing here; the commits it brings in are
// listed one by one.
function pathsTouched(repoRoot, from, to) {
  const opts = ["--no-renames", "--ignore-submodules=none", "--no-ext-diff", "--name-only", "-z"];
  const final = git(repoRoot, ["diff", ...opts, from, to]);
  const commits = git(repoRoot, ["log", "--no-merges", ...opts, "--format=", `${from}..${to}`]);
  return [...new Set(`${final}\0${commits}`.split("\0").filter(Boolean))];
}

// A path as one line of output.
const shown = (path) => (/[\0-\x1f]/.test(path) ? JSON.stringify(path) : path);

// The digests an approval may have recorded for this work.md: the text Git
// holds, and the same text with CRLF line ends, which is what a checkout
// with core.autocrlf or an eol attribute hashed.
function descriptionDigests(text) {
  return [sha256(text), sha256(text.replace(/\r?\n/g, "\r\n"))];
}

// { ready, reason } for one work at one commit. `reason` is one line: what
// is missing and the next step when not ready, what was found when ready.
// `head` is the commit to judge (default HEAD). The records are read from
// the checkout's HEAD when it contains that commit (a session checking the
// approved commit itself, its records committed on top), else from the
// commit itself (CI checking a pushed head).
export function workReadiness(repoRoot, workId, { head = "HEAD", repoLabel = "." } = {}) {
  const resolved = tryGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${head}^{commit}`])?.trim();
  if (!resolved) {
    throw new Error(`${head} is not a commit in this repository`);
  }
  const checkout = tryGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim() ?? null;
  const source = checkout && (checkout === resolved || tryGit(repoRoot, ["merge-base", "--is-ancestor", resolved, checkout]) !== null)
    ? checkout
    : resolved;
  const folder = `delivery/work/${workId}`;
  const at = (path) => tryGit(repoRoot, ["show", `${source}:${folder}/${path}`]);
  const review = `buildbeat review --repo ${repoLabel} --work ${workId}`;
  const notReady = (reason) => ({ ready: false, head: resolved, reason });

  const description = at("work.md");
  if (description === null) {
    return notReady(`${short(source)} has no ${folder}/work.md; commit the accepted work.md, or check a commit that has it`);
  }
  const { rows, badLine } = decisionRows(at("decisions.jsonl"));
  if (badLine !== null) {
    return notReady(`line ${badLine} of ${folder}/decisions.jsonl at ${short(source)} is not a JSON record; restore it from Git history before going on`);
  }
  // Decisions on a review's final step. Earlier versions also recorded
  // approvals of intermediate steps (enter-build, enter-fix) and a
  // session's adoption of its own changes (adopted): neither is a merge.
  const decided = rows.filter((row) => row.transition === "enter-wait-merge" && typeof row.run === "string" && row.adopted === undefined);
  const latest = decided.at(-1);
  // A review still waiting for the person (this machine's runtime only),
  // of a commit the commit checked contains: one on another branch is
  // another line of work.
  const waiting = waitingReview(repoRoot, workId);
  if (
    waiting &&
    !decided.some((row) => row.run === waiting.runId) &&
    (waiting.candidate === resolved || tryGit(repoRoot, ["merge-base", "--is-ancestor", waiting.candidate, resolved]) !== null)
  ) {
    return notReady(`review ${waiting.runId} of ${workId} (${short(waiting.candidate)}) waits for a person's decision; buildbeat status --repo ${repoLabel} --work ${workId} shows what it needs, then commit the records of ${workId}`);
  }
  // Records the checkout has but HEAD does not: a decision made since,
  // findings, a run record. Before the decisions are judged, so that an
  // approval made and not yet committed is not reported as missing. Read
  // without refreshing the index.
  if (resolved === checkout) {
    const dirty = execFileSync("git", ["-C", repoRoot, "status", "--porcelain", "-z", "--untracked-files=all", "--", folder], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    })
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3));
    if (dirty.length > 0) {
      return notReady(`${dirty.length} record file(s) of ${workId} are not committed, e.g. ${shown(dirty[0])}; commit them`);
    }
  }
  if (!latest) {
    return notReady(`${short(source)} carries no approved review of ${workId}; ${review}, then have a person approve it and commit the records`);
  }
  if (latest.decision !== "approved" || typeof latest.subject?.candidate !== "string") {
    return notReady(`the latest decision on ${workId} at ${short(source)} is ${latest.decision} (${latest.run}); fix it in a new commit and ${review}`);
  }
  const candidate = latest.subject.candidate;
  if (candidate !== resolved) {
    if (tryGit(repoRoot, ["cat-file", "-e", `${candidate}^{commit}`]) === null) {
      return notReady(`approved commit ${short(candidate)} (${latest.run}) is not in this clone; fetch the history that holds it (a shallow CI checkout needs the full history, e.g. fetch-depth: 0)`);
    }
    if (tryGit(repoRoot, ["merge-base", "--is-ancestor", candidate, resolved]) === null) {
      return notReady(`${short(resolved)} does not contain approved commit ${short(candidate)} (${latest.run}); ${review}`);
    }
    const outside = pathsTouched(repoRoot, candidate, resolved).filter((path) => !path.startsWith(`${folder}/`));
    if (outside.length > 0) {
      return notReady(`the commits after approved commit ${short(candidate)} (${latest.run}) up to ${short(resolved)} change ${outside.length} file(s) outside ${folder}/, e.g. ${shown(outside[0])}; ${review}`);
    }
  }
  // The approved work.md, both where the records are and in the commit
  // checked: a clean checkout of that commit sees only the latter.
  for (const [commit, text] of [[source, description], [resolved, tryGit(repoRoot, ["show", `${resolved}:${folder}/work.md`])]]) {
    if (text === null || !descriptionDigests(text).includes(latest.subject.planDigest)) {
      return notReady(`work.md at ${short(commit)} is not the one approved in ${latest.run}; accept it again and ${review}`);
    }
  }
  if (at(`runs/${latest.run}/run-record.json`) === null) {
    return notReady(`${short(source)} does not carry ${folder}/runs/${latest.run}/run-record.json; commit the review records of ${workId}`);
  }
  const reviewed = latest.reviewed === false ? "verified, not reviewed" : "reviewed";
  return {
    ready: true,
    head: resolved,
    candidate,
    run: latest.run,
    reason: `${workId} approved ${short(candidate)} (${latest.run}, ${reviewed}) by ${latest.by ?? "?"}; records committed at ${short(source)}`,
  };
}
