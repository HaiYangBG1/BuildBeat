// Whether a work can go up for merge (WORK-CHECK-READY): `buildbeat check
// --work <ID> --ready` answers from what a commit carries, so a pre-push
// hook or the project's CI gets an exit code. Real incident: a session
// pushed and opened a pull request three minutes after its review stopped
// for the person's decision, with nothing approved and no records
// committed; the project's own CI check failed, and the pull request sat
// unnoticed for five hours after the session had ended.
//
// In local approval mode (default), ready means: no review of the work waits
// for a decision; the latest decision on a review's final step approved it;
// the approved commit is the commit checked, or every commit after it changes
// only the work's own folder; the records (the approval, its run record, the
// approved work.md) are committed.
//
// In pull-request approval mode (`approval: pr` in the trusted run config, or
// explicit `--reviewed`), merge approval happens on the PR platform. Ready
// then verifies the committed run-record, accepted work.md digest, verify L2+
// evidence (and screenshots when required), review evidence and committed
// review-findings.jsonl adjudications directly from Git, with no post-candidate
// code changes outside the work's own folder. Ready is never permission to
// merge, push or release.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import { VERIFY_ONLY_NAME } from "../engine/workflow.js";
import { parseYamlSubset } from "../engine/yaml-subset.js";
import { waitingReview } from "./decisions.js";
import { fingerprintFinding, isPreExisting, latestAdjudications } from "./findings.js";

const GRADES = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };
const SEVERITY = { P0: 0, P1: 1, P2: 2, P3: 3 };
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVIEW_REPORT_REF = /(?:^|\/)review-[0-9]+\.json$/;
const SCREENSHOT_REF = /(?:^|\/)screenshots\/verify-[0-9]+\/[^/]+\.png$/i;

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

// Parses a JSONL file strictly: a torn line could hide a later decision or
// finding adjudication, so it is never skipped.
function parseJsonlRows(text) {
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

// The digests an approval or run may have recorded for this work.md: the text
// Git holds, and the same text with CRLF line ends, which is what a checkout
// with core.autocrlf or an eol attribute hashed.
function descriptionDigests(text) {
  return [sha256(text), sha256(text.replace(/\r?\n/g, "\r\n"))];
}

function resolveCommit(repoRoot, ref) {
  if (typeof ref !== "string" || ref.trim() === "" || ref.startsWith("-")) {
    throw new Error(`${ref} is not a commit in this repository`);
  }
  const resolved = tryGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])?.trim();
  if (!resolved) {
    throw new Error(`${ref} is not a commit in this repository`);
  }
  return resolved;
}

// Reads the effective `approval` ("local" | "pr") and `maxReviewSeverity`
// ("P2" | "P3") settings from committed run configs at `ref`. Fails closed if
// a committed config file cannot be parsed or holds an invalid value.
function configPolicyAt(repoRoot, ref, workId) {
  let mode = "local";
  let maxSeverity = "P2";
  for (const path of ["delivery/run-config.yaml", `delivery/work/${workId}/run-config.yaml`]) {
    const raw = tryGit(repoRoot, ["show", `${ref}:${path}`]);
    if (raw === null) continue;
    let parsed;
    try {
      parsed = parseYamlSubset(raw);
    } catch (error) {
      return { ok: false, problem: `${path} at ${short(ref)} could not be parsed (${error.message})` };
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.approval !== undefined) {
        if (!["local", "pr"].includes(parsed.approval)) {
          return { ok: false, problem: `${path} at ${short(ref)} has invalid approval: ${JSON.stringify(parsed.approval)}` };
        }
        mode = parsed.approval;
      }
      if (parsed.maxReviewSeverity !== undefined) {
        if (!["P2", "P3"].includes(parsed.maxReviewSeverity)) {
          return { ok: false, problem: `${path} at ${short(ref)} has invalid maxReviewSeverity: ${JSON.stringify(parsed.maxReviewSeverity)}` };
        }
        maxSeverity = parsed.maxReviewSeverity;
      }
    }
  }
  return { ok: true, mode, maxSeverity };
}

function stricterSeverity(a, b) {
  return (SEVERITY[a] ?? SEVERITY.P2) >= (SEVERITY[b] ?? SEVERITY.P2) ? a : b;
}

function attemptNumber(runId) {
  return Number(/-(\d+)$/.exec(String(runId))?.[1] ?? 0);
}

// Every committed run-record.json under delivery/work/<workId>/runs/ at `source`.
// Fails closed if any record is invalid JSON or does not match its work/run directory.
function committedRunRecords(repoRoot, source, workId) {
  const prefix = `delivery/work/${workId}/runs/`;
  const listed = tryGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", source, "--", prefix]);
  if (!listed) {
    return { records: [], badReason: null };
  }
  const records = [];
  for (const path of listed.split("\0").filter(Boolean)) {
    if (!path.startsWith(prefix) || !path.endsWith("/run-record.json")) continue;
    const inner = path.slice(prefix.length, -"/run-record.json".length);
    if (!inner || inner.includes("/")) continue;
    const raw = tryGit(repoRoot, ["show", `${source}:${path}`]);
    if (raw === null) continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return {
        records: [],
        badReason: `${path} at ${short(source)} is not a valid JSON record; restore it from Git history before going on`,
      };
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      return {
        records: [],
        badReason: `${path} at ${short(source)} is not a valid JSON record; restore it from Git history before going on`,
      };
    }
    if (record.work !== workId || record.run !== inner) {
      return {
        records: [],
        badReason: `${path} at ${short(source)} belongs to ${record.work ?? "?"}/${record.run ?? "?"}, not ${workId}/${inner}`,
      };
    }
    records.push({ run: inner, path, record });
  }
  records.sort(
    (a, b) =>
      (Date.parse(a.record.startedAt) || 0) - (Date.parse(b.record.startedAt) || 0) ||
      attemptNumber(a.run) - attemptNumber(b.run) ||
      a.run.localeCompare(b.run),
  );
  return { records, badReason: null };
}

export function isNewerFindingRow(row, runId, finishedAt) {
  if (!row.run || row.run === runId) return false;
  const rowAttempt = attemptNumber(row.run);
  const runAttempt = attemptNumber(runId);
  if (rowAttempt > 0 && runAttempt > 0 && rowAttempt !== runAttempt) {
    return rowAttempt > runAttempt;
  }
  if (typeof row.ts === "string" && typeof finishedAt === "string") {
    return row.ts > finishedAt;
  }
  return false;
}

// Verifies a run-record's evidence, accepted work.md digest, and committed
// review-findings.jsonl adjudications directly from Git objects.
function verifyRunEvidence({
  repoRoot,
  workId,
  folder,
  source,
  resolved,
  description,
  resolvedDescription,
  decisions,
  review,
  runId,
  record,
  planDigestFallback = null,
  configMaxSeverity = "P2",
  notReady,
}) {
  if (record.terminal?.status !== "SUCCEEDED") {
    return notReady(`latest review ${runId} of ${workId} at ${short(source)} ended ${record.terminal?.status ?? "UNKNOWN"}; fix it in a new commit and ${review}`);
  }
  const candidate = record.workspaces?.[runId]?.candidate;
  if (typeof candidate !== "string" || !FULL_SHA.test(candidate)) {
    return notReady(`run record ${runId} of ${workId} at ${short(source)} names no candidate commit; ${review}`);
  }
  if (candidate !== resolved) {
    if (tryGit(repoRoot, ["cat-file", "-e", `${candidate}^{commit}`]) === null) {
      return notReady(`reviewed commit ${short(candidate)} (${runId}) is not in this clone; fetch the history that holds it (a shallow CI checkout needs the full history, e.g. fetch-depth: 0)`);
    }
    if (tryGit(repoRoot, ["merge-base", "--is-ancestor", candidate, resolved]) === null) {
      return notReady(`${short(resolved)} does not contain reviewed commit ${short(candidate)} (${runId}); ${review}`);
    }
    const outside = pathsTouched(repoRoot, candidate, resolved).filter((path) => !path.startsWith(`${folder}/`));
    if (outside.length > 0) {
      return notReady(`the commits after reviewed commit ${short(candidate)} (${runId}) up to ${short(resolved)} change ${outside.length} file(s) outside ${folder}/, e.g. ${shown(outside[0])}; ${review}`);
    }
  }
  const planDigest = record.planDigest ?? planDigestFallback;
  if (typeof planDigest !== "string" || !planDigest.startsWith("sha256:")) {
    return notReady(`run record ${runId} of ${workId} at ${short(source)} has no work.md digest; ${review}`);
  }
  for (const [commit, text] of [[source, description], [resolved, resolvedDescription]]) {
    if (text === null || !descriptionDigests(text).includes(planDigest)) {
      return notReady(`work.md at ${short(commit)} is not the one reviewed in ${runId}; accept it again and ${review}`);
    }
  }
  const accepted = decisions
    .filter((row) => row.transition === "accept-work" && row.decision === "approved")
    .at(-1);
  if (!accepted || !descriptionDigests(description).includes(accepted.subject?.digest)) {
    return notReady(`work.md at ${short(source)} has no matching acceptance in ${folder}/decisions.jsonl; accept it and commit the records`);
  }
  const checks = record.deliveryChecks ?? {};
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const verify = [...evidence]
    .reverse()
    .find(
      (item) =>
        item &&
        typeof item === "object" &&
        item.kind === "command" &&
        item.status === "passed" &&
        (GRADES[item.grade] ?? -1) >= GRADES.L2 &&
        item.subject === candidate &&
        typeof item.digest === "string" &&
        SHA256_DIGEST.test(item.digest) &&
        /(?:^|\/)verify-[0-9]+\.log$/.test(item.ref ?? ""),
    );
  if (!verify) {
    return notReady(`run record ${runId} of ${workId} at ${short(source)} has no passed L2+ verify evidence for ${short(candidate)}; ${review}`);
  }
  if (checks.requireScreenshot === true) {
    const shots = evidence.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        item.kind === "screenshot" &&
        item.status === "passed" &&
        item.source === verify.ref &&
        item.subject === candidate &&
        typeof item.ref === "string" &&
        SCREENSHOT_REF.test(item.ref.trim()) &&
        typeof item.digest === "string" &&
        SHA256_DIGEST.test(item.digest),
    );
    if (shots.length === 0) {
      return notReady(`run record ${runId} of ${workId} at ${short(source)} has no screenshot evidence for ${short(candidate)}; ${review}`);
    }
  }
  const recordMaxSeverity = checks.maxSeverity ?? "P2";
  if (SEVERITY[recordMaxSeverity] === undefined) {
    return notReady(`run record ${runId} of ${workId} at ${short(source)} has unknown maxSeverity ${JSON.stringify(recordMaxSeverity)}`);
  }
  const maxSeverity = stricterSeverity(recordMaxSeverity, configMaxSeverity);
  const findingsText = tryGit(repoRoot, ["show", `${source}:${folder}/review-findings.jsonl`]);
  const { rows: findingRows, badLine: badFindingLine } = parseJsonlRows(findingsText);
  if (badFindingLine !== null) {
    return notReady(`line ${badFindingLine} of ${folder}/review-findings.jsonl at ${short(source)} is not a JSON record; restore it from Git history before going on`);
  }
  const adjudications = latestAdjudications(findingRows);
  const blocksRow = (row) => {
    if ((SEVERITY[row.severity] ?? 0) >= SEVERITY[maxSeverity]) return false;
    const verdict = adjudications.get(row.fingerprint);
    if (verdict) return verdict.action !== "dismiss";
    return !isPreExisting(row);
  };
  // Any finding row belonging to a newer run means a newer review ran after
  // `runId` without a passing committed run-record (for example it stopped in
  // WAITING_HUMAN on a re-raised blocking finding or tightened severity floor).
  const newerRunRow = findingRows.find(
    (row) => row.kind === "finding" && isNewerFindingRow(row, runId, record.finishedAt),
  );
  if (newerRunRow) {
    return notReady(`newer review ${newerRunRow.run} recorded findings in ${folder}/review-findings.jsonl without a passing committed run record; finish that review and commit its records, or ${review}`);
  }
  if (record.workflow === VERIFY_ONLY_NAME) {
    const open = new Set(
      findingRows
        .filter((row) => row.kind === "finding" && blocksRow(row))
        .map((row) => row.fingerprint),
    );
    if (open.size > 0) {
      return notReady(`${runId} is verify-only and ${open.size} finding(s) of ${workId} more severe than ${maxSeverity} are not dismissed; dismiss them and commit ${folder}/review-findings.jsonl`);
    }
  } else {
    const reviews = evidence.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        item.kind === "review" &&
        item.subject === candidate &&
        typeof item.ref === "string" &&
        REVIEW_REPORT_REF.test(item.ref.trim()) &&
        typeof item.digest === "string" &&
        SHA256_DIGEST.test(item.digest) &&
        (item.status === "passed" || item.status === "failed") &&
        Array.isArray(item.findings),
    );
    if (reviews.length === 0) {
      return notReady(`run record ${runId} of ${workId} at ${short(source)} has no valid review evidence for ${short(candidate)}; ${review}`);
    }
    const invalidFailure = reviews.find(
      (item) =>
        item.status === "failed" &&
        !item.findings.some((finding) => finding && (finding.severity === "P0" || finding.severity === "P1")),
    );
    if (invalidFailure) {
      return notReady(`run record ${runId} of ${workId} at ${short(source)} marks review failed without any P0/P1 finding; ${review}`);
    }
    // Require committed dismiss adjudications in review-findings.jsonl rather
    // than trusting suppressedFingerprints alone, so forgetting to commit
    // review-findings.jsonl cannot bypass adjudication checks in CI.
    const blocking = reviews
      .flatMap((item) =>
        item.findings.filter((finding) => {
          if (!finding || typeof finding !== "object" || typeof finding.summary !== "string") {
            return true;
          }
          const fp = fingerprintFinding(finding);
          const verdict = adjudications.get(fp);
          if (verdict) return verdict.action !== "dismiss";
          if (isPreExisting(finding)) return false;
          return true;
        }),
      )
      .filter((finding) => (SEVERITY[finding?.severity] ?? 0) < SEVERITY[maxSeverity]);
    if (blocking.length > 0) {
      return notReady(`${runId} has ${blocking.length} undismissed finding(s) more severe than ${maxSeverity}; fix in a new commit and ${review}, or dismiss and commit ${folder}/review-findings.jsonl`);
    }
    const recordedForRun = findingRows.filter(
      (row) => row.kind === "finding" && row.run === runId && blocksRow(row),
    );
    if (recordedForRun.length > 0) {
      return notReady(`${runId} has ${recordedForRun.length} undismissed finding(s) in ${folder}/review-findings.jsonl more severe than ${maxSeverity}; fix in a new commit and ${review}, or dismiss and commit ${folder}/review-findings.jsonl`);
    }
  }
  return { ok: true, candidate };
}

// Verifies a pull-request-mode run-record directly from Git objects at
// `source` and `resolved` without requiring a local merge approval row.
function verifyReviewedRun({
  repoRoot,
  workId,
  folder,
  source,
  resolved,
  description,
  resolvedDescription,
  decisions,
  review,
  records,
  configMaxSeverity = "P2",
  notReady,
}) {
  const active = records.filter((item) => item.record.pass === true && item.record.terminal?.status !== "SUPERSEDED");
  const latestItem = active.at(-1);
  if (!latestItem) {
    return notReady(`${short(source)} carries no passing review of ${workId}; ${review}, then commit the records`);
  }
  const { run: runId, record } = latestItem;
  const rejected = decisions
    .filter((row) => row.transition === "enter-wait-merge" && row.run === runId && row.adopted === undefined)
    .at(-1);
  if (rejected && rejected.decision !== "approved") {
    return notReady(`the latest decision on ${workId} at ${short(source)} is ${rejected.decision} (${runId}); fix it in a new commit and ${review}`);
  }
  const verified = verifyRunEvidence({
    repoRoot,
    workId,
    folder,
    source,
    resolved,
    description,
    resolvedDescription,
    decisions,
    review,
    runId,
    record,
    configMaxSeverity,
    notReady,
  });
  if (!verified.ok) return verified;
  const reviewed = record.workflow === VERIFY_ONLY_NAME ? "verified, not reviewed" : "reviewed";
  return {
    ready: true,
    head: resolved,
    candidate: verified.candidate,
    run: runId,
    approval: "pr",
    reason: `${workId} reviewed ${short(verified.candidate)} (${runId}, ${reviewed}, approval on PR); records committed at ${short(source)}`,
  };
}

// Discovers every work under delivery/work/<ID>/ touched between `base` and
// `head`, including works whose work.md was omitted or deleted so CI fails
// closed instead of skipping them under `--allow-no-work`.
export function discoverChangedWorks(repoRoot, { base, head = "HEAD" } = {}) {
  const baseCommit = resolveCommit(repoRoot, base);
  const headCommit = resolveCommit(repoRoot, head);
  const mergeBase = tryGit(repoRoot, ["merge-base", baseCommit, headCommit])?.trim();
  if (!mergeBase) {
    throw new Error(`no common ancestor between ${short(baseCommit)} and ${short(headCommit)} (fetch full history in shallow clones)`);
  }
  const opts = ["--no-renames", "--ignore-submodules=none", "--no-ext-diff", "--name-only", "-z"];
  const changed = git(repoRoot, ["diff", ...opts, mergeBase, headCommit]).split("\0").filter(Boolean);
  const ids = new Set();
  for (const path of changed) {
    const match = /^delivery\/work\/([^/]+)\//.exec(path);
    if (!match) continue;
    const id = match[1];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes("..")) continue;
    ids.add(id);
  }
  return { base: baseCommit, head: headCommit, works: [...ids].sort() };
}

// { ready, reason } for one work at one commit. `reason` is one line: what
// is missing and the next step when not ready, what was found when ready.
// `head` is the commit to judge (default HEAD). The records are read from
// the checkout's HEAD when it contains that commit (a session checking the
// approved commit itself, its records committed on top), else from the
// commit itself (CI checking a pushed head). When `configRef` is supplied
// (e.g. a PR's `--base`), the `approval` mode is read from that trusted ref
// so a PR branch cannot silently switch `local` to `pr`.
export function workReadiness(
  repoRoot,
  workId,
  { head = "HEAD", repoLabel = ".", reviewed = false, configRef = null } = {},
) {
  const resolved = resolveCommit(repoRoot, head);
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
  const { rows, badLine } = parseJsonlRows(at("decisions.jsonl"));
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
  const resolvedDescription = tryGit(repoRoot, ["show", `${resolved}:${folder}/work.md`]);

  // Determine whether PR-mode review records (without a local merge approval)
  // are accepted for this check, and read any committed severity floor. When
  // `configRef` (e.g. a PR's `--base`) is given, BOTH the base ref and the
  // candidate tree must allow `pr`, so a PR branch cannot weaken `local` to
  // `pr`, while an individual work on the PR branch can still tighten `pr`
  // back to `local` or tighten `maxReviewSeverity` to `P3`.
  const headPolicy = configPolicyAt(repoRoot, source, workId);
  if (!headPolicy.ok) {
    return notReady(headPolicy.problem);
  }
  let configMaxSeverity = headPolicy.maxSeverity;
  let allowReviewed = reviewed === true;
  if (configRef) {
    const basePolicy = configPolicyAt(repoRoot, resolveCommit(repoRoot, configRef), workId);
    if (!basePolicy.ok) {
      return notReady(basePolicy.problem);
    }
    configMaxSeverity = stricterSeverity(configMaxSeverity, basePolicy.maxSeverity);
    if (!allowReviewed) {
      allowReviewed = basePolicy.mode === "pr" && headPolicy.mode === "pr";
    }
  } else if (!allowReviewed) {
    allowReviewed = headPolicy.mode === "pr";
  }

  if (allowReviewed) {
    const { records, badReason } = committedRunRecords(repoRoot, source, workId);
    if (badReason !== null) {
      return notReady(badReason);
    }
    const active = records.filter((item) => item.record.pass === true && item.record.terminal?.status !== "SUPERSEDED");
    const latestRun = active.at(-1);
    const locallyApprovedLatest =
      latest &&
      latest.decision === "approved" &&
      latestRun &&
      latestRun.run === latest.run;
    if (locallyApprovedLatest) {
      // Even when a local merge approval exists on the latest run, re-verify
      // its evidence and latest committed finding adjudications (e.g. a P1
      // re-opened via `accept` after approval still blocks `--reviewed`).
      const verified = verifyRunEvidence({
        repoRoot,
        workId,
        folder,
        source,
        resolved,
        description,
        resolvedDescription,
        decisions: rows,
        review,
        runId: latestRun.run,
        record: latestRun.record,
        planDigestFallback: latest.subject?.planDigest ?? null,
        configMaxSeverity,
        notReady,
      });
      if (!verified.ok) return verified;
    } else {
      // If there is a newer rejection in decisions.jsonl with no newer run,
      // preserve the explicit rejected message.
      if (latest && latest.decision !== "approved" && (!latestRun || latestRun.run === latest.run)) {
        return notReady(`the latest decision on ${workId} at ${short(source)} is ${latest.decision} (${latest.run}); fix it in a new commit and ${review}`);
      }
      return verifyReviewedRun({
        repoRoot,
        workId,
        folder,
        source,
        resolved,
        description,
        resolvedDescription,
        decisions: rows,
        review,
        records,
        configMaxSeverity,
        notReady,
      });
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
  for (const [commit, text] of [[source, description], [resolved, resolvedDescription]]) {
    if (text === null || !descriptionDigests(text).includes(latest.subject.planDigest)) {
      return notReady(`work.md at ${short(commit)} is not the one approved in ${latest.run}; accept it again and ${review}`);
    }
  }
  if (at(`runs/${latest.run}/run-record.json`) === null) {
    return notReady(`${short(source)} does not carry ${folder}/runs/${latest.run}/run-record.json; commit the review records of ${workId}`);
  }
  const reviewedLabel = latest.reviewed === false ? "verified, not reviewed" : "reviewed";
  return {
    ready: true,
    head: resolved,
    candidate,
    run: latest.run,
    reason: `${workId} approved ${short(candidate)} (${latest.run}, ${reviewedLabel}) by ${latest.by ?? "?"}; records committed at ${short(source)}`,
  };
}
