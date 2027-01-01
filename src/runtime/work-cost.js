// Work-level cost (iteration 09): what a work has already consumed across
// every run of it, superseded ones included. Per-run budgets were bypassed
// by "one run per review round" (a pilot work ran 21 runs and 9 review
// rounds while the preset's two-round cap never fired), and a work that ate
// ten runs and a day was cut by the owner as "cost > benefit" with no
// number in front of them. Derived only: runtime ledgers first, run-records
// for runs whose runtime was wiped. Nothing is written.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  fingerprintFinding,
  formatFindingLocation,
  isPreExisting,
  latestAdjudications,
  readFindingsAccount,
  repeatedAnchors,
} from "./findings.js";
import { readRunLedgers } from "./overview-repos.js";

// How each human wait ended. Counting waits alone hid where the time went:
// one work showed 32 minutes of decided waits while 11 hours had passed on
// a request nobody answered before a new run superseded it.
export const WAIT_KINDS = ["decided", "superseded", "stopped", "open"];

function emptyWaits() {
  return Object.fromEntries(WAIT_KINDS.map((kind) => [kind, { count: 0, ms: 0 }]));
}

function addWait(bucket, ms) {
  bucket.count += 1;
  if (Number.isFinite(ms) && ms > 0) {
    bucket.ms += ms;
  }
}

// Cost facts of one ledger: review rounds, human waits and how each ended,
// infra failures and worker wall time (STEP_STARTED → STEP_FINISHED per
// attempt). A wait runs from HUMAN_REQUESTED to the next DECISION_RECORDED
// (decided) or to a RUN_TERMINAL without a decision (superseded or
// stopped); a run still waiting counts up to `now` (open). A request
// repeated before any decision (a resumed run asks again for the same
// decision) continues the same wait from the first request: counting it
// again would count the overlapping time twice.
export function ledgerCost(ledger, { now = Date.now() } = {}) {
  const cost = {
    reviewRounds: 0,
    humanWaits: 0,
    waits: emptyWaits(),
    infraFailures: 0,
    workerMs: 0,
    // Wall time per step (verify, review), for status --metrics
    // (WORK-STATUS-METRICS); run records before it carry workerMs only.
    stepMs: {},
  };
  const open = new Map();
  let interrupted = false;
  let waitingSince = null;
  let terminal = false;
  for (const event of ledger.events) {
    if (event.type === "RUN_INTERRUPTED") {
      interrupted = true;
    } else if (event.type === "STEP_STARTED") {
      open.set(`${event.data.step}#${event.data.attempt}`, Date.parse(event.ts));
    } else if (event.type === "STEP_FINISHED") {
      const key = `${event.data.step}#${event.data.attempt}`;
      const startedAt = open.get(key);
      if (startedAt !== undefined) {
        const ms = Date.parse(event.ts) - startedAt;
        if (!event.data.queuedOnly && Number.isFinite(ms) && ms > 0) {
          cost.workerMs += ms;
          // A step closed by a later review (after RUN_INTERRUPTED), long
          // after its process died: that time ran nothing.
          // Neither is a step that was stopped half way: its time says
          // nothing about how long the step takes.
          if (!interrupted && event.data.status !== "stopped") {
            cost.stepMs[event.data.step] = (cost.stepMs[event.data.step] ?? 0) + ms;
          }
        }
        open.delete(key);
      }
      if (event.data.step === "review" && event.data.status !== "stopped") {
        cost.reviewRounds += 1;
      }
      if (event.data.infra === true) {
        cost.infraFailures += 1;
      }
    } else if (event.type === "HUMAN_REQUESTED") {
      cost.humanWaits += 1;
      waitingSince ??= Date.parse(event.ts);
    } else if (event.type === "DECISION_RECORDED") {
      if (waitingSince !== null) {
        addWait(cost.waits.decided, Date.parse(event.ts) - waitingSince);
        waitingSince = null;
      }
    } else if (event.type === "RUN_TERMINAL") {
      terminal = true;
      if (waitingSince !== null) {
        const kind = event.data?.status === "SUPERSEDED" ? "superseded" : "stopped";
        addWait(cost.waits[kind], Date.parse(event.ts) - waitingSince);
        waitingSince = null;
      }
    }
  }
  if (waitingSince !== null && !terminal) {
    addWait(cost.waits.open, now - waitingSince);
  }
  return cost;
}

// Every run of a work, for what is counted across them. Runtime ledgers
// first, run records for runs whose runtime is gone (another machine, a
// cleaned directory). ledgers: the repository's run ledgers already read for
// this call (readRunLedgers); without them every ledger is read here.
function workRuns(repoRoot, workId, ledgers) {
  const seen = new Set();
  const runs = [];
  for (const { ledger } of ledgers ?? readRunLedgers(repoRoot)) {
    const state = ledger.state;
    if (ledger.corruption || !state.run || state.run.work !== workId) {
      continue;
    }
    seen.add(state.run.id);
    const { reviewRounds, humanWaits } = ledgerCost(ledger);
    runs.push({ id: state.run.id, pass: state.run.pass, startedAt: ledger.events?.[0]?.ts, evidence: state.evidence, terminal: state.terminal, reviewRounds, humanWaits });
  }
  const recordsDir = join(repoRoot, "delivery", "work", workId, "runs");
  if (existsSync(recordsDir)) {
    for (const entry of readdirSync(recordsDir)) {
      const path = join(recordsDir, entry, "run-record.json");
      if (seen.has(entry) || !existsSync(path)) {
        continue;
      }
      let record;
      try {
        record = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue;
      }
      runs.push({
        id: entry,
        pass: record.pass,
        startedAt: record.startedAt,
        evidence: record.evidence,
        terminal: record.terminal,
        // Early records carry attempts only; the cost block is preferred.
        reviewRounds: record.cost?.reviewRounds ?? record.attempts?.review ?? 0,
        humanWaits: record.cost?.humanWaits,
      });
    }
  }
  return runs.sort(byStart);
}

// What a work has consumed so far, across every run of it: review rounds and
// findings.
export function computeWorkCost(repoRoot, workId, { ledgers = null } = {}) {
  const runs = workRuns(repoRoot, workId, ledgers);
  return {
    runs: runs.length,
    reviewRounds: runs.reduce((sum, run) => sum + run.reviewRounds, 0),
    findings: readFindingsAccount(repoRoot, workId).filter((row) => row.kind === "finding").length,
    blockingStreak: blockingStreak(runs),
  };
}

// The reviewer's own reports among a run's evidence, in order: a verifier
// may write findings too, recorded under the same kind.
const REVIEW_REPORT = /(?:^|\/)review-\d+\.json$/;

export function reviewerReports(evidence) {
  return (evidence ?? []).filter(
    (item) => item.kind === "review" && REVIEW_REPORT.test(String(item.ref ?? "")) && (item.status === "failed" || item.status === "passed"),
  );
}

export function verifyLogs(evidence) {
  return (evidence ?? []).filter(
    (item) => item.kind === "command" && /(?:^|\/)verify-\d+\.log$/.test(String(item.ref ?? "")),
  );
}

// The reports of a run that are finished reviews. In a run that ended
// CANCELLED without ever asking a person the tooling broke. When its verify
// had passed, that was the reviewer, and earlier versions recorded what a
// reviewer that timed out had written first: no verdict. When it had not, it
// was verify, beside a review that was done. A run a person rejected also ends
// CANCELLED, after its review was done.
export function finishedReviews(evidence, terminal, humanWaits) {
  const reviews = reviewerReports(evidence);
  const reviewerBroke =
    terminal?.status === "CANCELLED" && !(humanWaits > 0) && verifyLogs(evidence).at(-1)?.status === "passed";
  return reviewerBroke ? reviews.slice(0, -1) : reviews;
}

// How many of the latest reviews in a row raised a blocking finding. A run
// that reviewed nothing (verification failed, the tooling broke, still
// running) neither counts nor breaks the streak; a review with
// no blocking finding ends it. A work once went through 108 reviews this
// way, each fix inviting the next finding, and nothing asked a person. Only
// runs this version made count (pass: true, one review each): earlier versions
// retried and waited within a run, and their records cannot tell which report
// was a finished review.
function blockingStreak(runs) {
  let streak = 0;
  for (const run of runs.filter(({ pass }) => pass)) {
    for (const review of finishedReviews(run.evidence, run.terminal, run.humanWaits)) {
      streak = review.status === "failed" ? streak + 1 : 0;
    }
  }
  return streak;
}

// How many times in a row the work had passed with only findings left that
// hold nothing, and was changed and passed again (#221); 0 when the latest
// round leaves none. `grew` says that the latest round is one of them, not a
// merge or the same commit again. One work went through 23 rounds this way,
// each of them a pass, which is what ends the streak above.
export function minorOnlyStreak(repoRoot, workId, { atMost = "P2" } = {}) {
  const rows = readFindingsAccount(repoRoot, workId);
  const commits = [];
  for (const { evidence, terminal, humanWaits } of workRuns(repoRoot, workId, null).filter(({ pass }) => pass)) {
    const verify = verifyLogs(evidence).at(-1);
    const review = finishedReviews(evidence, terminal, humanWaits).at(-1);
    // A verification that a blocking finding stopped leaves no log.
    const sha = verify?.subject ?? review?.subject;
    const { blocking, minor } = standingFindings(rows, review?.findings ?? [], atMost);
    const cancelled = terminal?.status === "CANCELLED";
    if (!sha || (cancelled && !(humanWaits > 0) && blocking.length === 0)) {
      continue; // the tooling broke: says nothing about the commit
    }
    const passed = review !== undefined && blocking.length === 0 && verify?.status === "passed" && !cancelled && terminal?.status !== "FAILED";
    // The same commit sent again: its last round counts.
    const again = commits.at(-1)?.sha === sha ? commits.pop() : null;
    commits.push({ sha, passed, minor: minor.length, passedBefore: again?.passed === true });
  }
  let streak = 0;
  let grew = false;
  commits.forEach((commit, index) => {
    const before = commits[index - 1];
    grew = false;
    if (!commit.passed || !before?.passed || before.minor === 0) {
      streak = 0;
    } else if (codeChanged(repoRoot, before.sha, commit.sha)) {
      streak += 1;
      grew = !commit.passedBefore;
    }
  });
  return commits.at(-1)?.minor > 0 ? { streak, grew } : { streak: 0, grew: false };
}

// Whether the work itself changed between two commits: neither a merge nor a
// commit of its records is a change made for a finding.
function codeChanged(repoRoot, before, after) {
  try {
    return execFileSync(
      "git",
      ["rev-list", "-1", "--no-merges", "--first-parent", `${before}..${after}`, "--", ":/", ":(top,exclude)delivery/work"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ) !== "";
  } catch {
    return true; // a commit that is gone (rebased, another machine)
  }
}

function byStart(a, b) {
  return (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0) || attemptNumber(a.id) - attemptNumber(b.id);
}

// Runs started in the same millisecond keep their numbered order
// (RUN-X-100 after RUN-X-99, which a string sort would not give).
function attemptNumber(id) {
  return Number(/-(\d+)$/.exec(String(id))?.[1] ?? 0);
}

// Every this many blocking reviews in a row, `review` tells the session to
// stop and ask the user before fixing again.
export const BLOCKING_STREAK_STOP = 3;

export function blockingStreakStop(streak) {
  return streak > 0 && streak % BLOCKING_STREAK_STOP === 0
    ? `stop: ${streak} reviews in a row found blocking problems; before fixing again, show the user where they keep coming from and ask whether to narrow the work, rule on the findings, or keep fixing`
    : null;
}

// The same for a work that keeps passing and keeps being changed.
export const MINOR_ONLY_STOP = 2;

export function minorOnlyStop({ streak, grew }) {
  return grew && streak % MINOR_ONLY_STOP === 0
    ? `stop: ${streak} times in a row this work had passed, with only findings left that hold nothing, and was changed and sent again; before changing it again, show the user what is left and ask whether to go on or leave it for the pull request`
    : null;
}

// Changed lines above this threshold trigger a non-blocking split advisory.
export const LARGE_DIFF_LINES = 1000;

export function largeDiffAdvisory(lines) {
  return Number.isFinite(lines) && lines > LARGE_DIFF_LINES
    ? `note: this work changes ${lines} lines (over ${LARGE_DIFF_LINES}); consider splitting it into sequential smaller works so reviews converge faster`
    : null;
}

// What a review found that still counts, split by whether it holds the commit:
// neither what was dismissed nor what was there before the change. Of the
// latter only what a person accepted holds the commit, and it is never minor.
function standingFindings(rows, findings, atMost) {
  const adjudicated = latestAdjudications(rows);
  const standing = findings.filter((finding) => {
    const verdict = adjudicated.get(fingerprintFinding(finding));
    return verdict?.action !== "dismiss" && (!isPreExisting(finding) || verdict?.action === "accept");
  });
  const holds = ({ severity }) => severity === "P0" || severity === "P1" || severity < atMost;
  return { blocking: standing.filter(holds), minor: standing.filter((finding) => !holds(finding) && !isPreExisting(finding)) };
}

const findingLine = (finding) => {
  const loc = formatFindingLocation(finding);
  return `  [${finding.severity} ${fingerprintFinding(finding)}]${loc ? ` ${loc}` : ""} ${finding.summary.slice(0, 200)}`;
};

// What to say about the findings that hold nothing (#208). Left unsaid, they
// were noticed after the commit had passed, and fixing them then cost another
// round of tests and review.
export function renderMinorFindings({ repoRoot, workId, repoLabel, findings = [], atMost = "P2", codeWillChange, stop = null }) {
  const { minor } = standingFindings(readFindingsAccount(repoRoot, workId), findings, atMost);
  if (minor.length === 0) {
    return [];
  }
  if (!codeWillChange) {
    return [
      ...(stop ? [stop] : []),
      `not blocking: ${minor.length} finding(s) stay open, for the pull request (buildbeat status --repo ${repoLabel} --work ${workId} --pr-body); changing the code for them now takes another round of tests and review`,
      ...(stop ? minor.map(findingLine) : []),
    ];
  }
  return [
    `not blocking: ${minor.length} finding(s); fix the ones worth it in the same commit, later they take a round of their own:`,
    ...minor.map(findingLine),
  ];
}

// Escalation packet printed under `stop:` so a person can rule on remaining
// blocking findings in one pass instead of continuing mechanical fix rounds.
export function renderBlockingEscalation({ repoRoot, workId, repoLabel, findings = [], atMost = "P2" }) {
  const rows = readFindingsAccount(repoRoot, workId);
  const { blocking } = standingFindings(rows, findings, atMost);
  const lines = blocking.map(findingLine);
  for (const anchor of repeatedAnchors(rows).slice(0, 5)) {
    lines.push(
      `  repeated anchor: ${anchor.file} (${anchor.category}) — ${anchor.rounds} rounds`,
    );
  }
  if (blocking.length > 0) {
    lines.push(
      `  rule on a finding: buildbeat decide --repo ${repoLabel} --work ${workId} --fingerprint <fp> --action accept|dismiss --by <you>`,
    );
  }
  return lines;
}

export function renderBlockingStreak(streak) {
  return `blocking streak: ${streak} review${streak === 1 ? "" : "s"} in a row found blocking problems`;
}

export function renderWorkCost(cost) {
  return `review rounds ${cost.reviewRounds} · findings ${cost.findings}`;
}
