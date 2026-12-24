// Where delivery time goes (WORK-STATUS-METRICS): `buildbeat status
// --metrics` sums up, per work and across works, the segments a work goes
// through. Real case: an owner asked why development to production had got
// slow; the answer took a hand-written script joining run records,
// decisions, findings and runtime ledgers, and showed the largest segment
// was after the merge, waiting to release, and the second the number of
// review rounds. Derived only, from the records BuildBeat already keeps:
// runtime ledgers first, run records for runs whose runtime is gone.
// Nothing is written. Merge time is the project's, not counted.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  anchorFingerprintFinding,
  isPreExisting,
  readFindingsAccount,
  repeatedAnchors,
} from "./findings.js";
import { readRunLedgers } from "./overview-repos.js";
import { formatMs } from "./hints.js";
import { readJsonl } from "./overview.js";
import { finishedReviews, ledgerCost, verifyLogs } from "./work-cost.js";

const SEVERITIES = ["P0", "P1", "P2", "P3"];
const BLOCKING = new Set(["P0", "P1"]);

const ms = (from, to) => {
  const span = Date.parse(to) - Date.parse(from);
  return Number.isFinite(span) && span >= 0 ? span : null;
};

// Nearest-rank percentile of the numbers given; null for none.
export function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summary(values) {
  const known = values.filter((value) => Number.isFinite(value));
  return { n: known.length, median: percentile(known, 50), p75: percentile(known, 75) };
}

function roundMean(values) {
  const known = values.filter((value) => Number.isFinite(value));
  if (known.length === 0) return null;
  return Math.round((known.reduce((sum, value) => sum + value, 0) / known.length) * 100) / 100;
}

// What one run contributes: when it ran, how it ended, how long verify and
// review took (null for records written before cost.stepMs), how long it
// waited for the person's decision.
function runFacts({ id, startedAt, finishedAt, status, cost, pass, reviewed, candidate, verified }) {
  const requested = cost?.waits?.decided?.count > 0 && finishedAt
    ? new Date(Date.parse(finishedAt) - cost.waits.decided.ms).toISOString()
    : null;
  return {
    id,
    pass: pass === true,
    startedAt,
    finishedAt: finishedAt ?? null,
    status,
    verifyMs: cost?.stepMs?.verify ?? null,
    reviewMs: cost?.stepMs?.review ?? null,
    decisionWaitMs: cost?.waits?.decided?.count > 0 ? cost.waits.decided.ms : null,
    // When the review finished and the run began waiting for a person.
    reviewedAt: requested,
    reviewed,
    candidate: candidate ?? null,
    verified,
  };
}

function workRuns(repoRoot, workId, ledgers) {
  const runs = new Map();
  for (const { ledger } of ledgers) {
    const state = ledger.state;
    if (ledger.corruption || !state.run || state.run.work !== workId) continue;
    const events = ledger.events ?? [];
    const cost = ledgerCost(ledger);
    runs.set(state.run.id, runFacts({
      id: state.run.id,
      pass: state.run.pass,
      startedAt: events[0]?.ts,
      finishedAt: state.terminal ? events.at(-1)?.ts : null,
      status: state.terminal?.status ?? state.run.status,
      cost,
      reviewed: reachedVerdict(state.evidence, state.terminal, cost.humanWaits),
      candidate: state.workspaces[state.run.id]?.candidate,
      verified: verifyVerdict(state.evidence, state.terminal),
    }));
  }
  const dir = join(repoRoot, "delivery", "work", workId, "runs");
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry, "run-record.json");
      if (runs.has(entry) || !existsSync(path)) continue;
      let record;
      try {
        record = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue;
      }
      runs.set(entry, runFacts({
        id: entry,
        pass: record.pass,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt,
        status: record.terminal?.status ?? null,
        cost: record.cost,
        reviewed: reachedVerdict(record.evidence, record.terminal, record.cost?.humanWaits),
        candidate: record.workspaces?.[entry]?.candidate,
        verified: verifyVerdict(record.evidence, record.terminal),
      }));
    }
  }
  // Runs of earlier versions (no pass: true) held several review rounds and
  // waits in one run and cannot be split into rounds: they are left out of
  // every figure and only counted, so the output can say so.
  return [...runs.values()]
    .filter((run) => run.startedAt)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || attempt(a.id) - attempt(b.id));
}

// Whether a run's reviewer reached a verdict of its own: a review taken over
// from an earlier run of the same commit is that run's. Only such runs count
// as reviewed rounds for findings.
function reachedVerdict(evidence, terminal, humanWaits) {
  return finishedReviews(evidence, terminal, humanWaits).some((item) => !item.reused);
}

// What verify said about a run's commit: "passed", "failed", or null when it
// said nothing (stopped, timed out, or the machine was not ready).
function verifyVerdict(evidence, terminal) {
  const last = verifyLogs(evidence).at(-1);
  if (last?.status === "passed") return "passed";
  return last?.status === "failed" && terminal?.status === "FAILED" ? "failed" : null;
}

// Two commits of a work with the same key are the same code to its verify:
// they differ in nothing but the work's own records, of which only its run
// config says what verify runs. A commit that is not in this clone is the same as itself.
function codeKey(repoRoot, workId, commit) {
  try {
    const records = `delivery/work/${workId}/`;
    const files = execFileSync("git", ["-C", repoRoot, "ls-tree", "-r", "-z", "--full-tree", commit], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\0").filter((entry) => {
      const path = entry.slice(entry.indexOf("\t") + 1);
      return !path.startsWith(records) || path === `${records}run-config.yaml`;
    });
    return createHash("sha256").update(files.join("\0")).digest("hex");
  } catch {
    return commit;
  }
}

// For a run whose verify said something: the other runs whose verify said the
// opposite about the same code. Then the tests or the machine are not steady:
// of 135 failed verifies in the pilot projects, 64 passed later with nothing
// changed.
function contradictions(repoRoot, workId, runs) {
  const keys = new Map();
  const keyOf = ({ candidate }) => {
    if (!keys.has(candidate)) keys.set(candidate, candidate ? codeKey(repoRoot, workId, candidate) : null);
    return keys.get(candidate);
  };
  return (run) => runs.filter((other) =>
    run.verified !== null && other.verified !== null && other.verified !== run.verified &&
    keyOf(run) !== null && keyOf(other) === keyOf(run));
}

// The latest earlier run whose verify said the opposite about the same code
// as run `runId` has, or null.
export function verifyContradicted(repoRoot, workId, runId) {
  const runs = workRuns(repoRoot, workId, readRunLedgers(repoRoot)).filter(isCurrent);
  const at = runs.findIndex(({ id }) => id === runId);
  return at === -1 ? null : contradictions(repoRoot, workId, runs.slice(0, at))(runs[at]).at(-1) ?? null;
}

const isCurrent = (run) => run.pass;

const attempt = (id) => Number(/-(\d+)$/.exec(String(id))?.[1] ?? 0);

// The segments of one work. Null where a segment has not happened.
export function workMetrics(repoRoot, workId, { ledgers = readRunLedgers(repoRoot) } = {}) {
  const workDir = join(repoRoot, "delivery", "work", workId);
  const decisions = readJsonl(join(workDir, "decisions.jsonl"));
  const allRuns = workRuns(repoRoot, workId, ledgers);
  const runs = allRuns.filter(isCurrent);
  const earlierRuns = allRuns.length - runs.length;
  // The first review is the first run of this version: an earlier run
  // started with build steps, so its start is no review (a work that spans
  // the upgrade shows a long accepted -> first review; the left out: line
  // says such runs exist).
  const first = runs[0] ?? null;
  const acceptedAt = decisions.find((row) => row.transition === "accept-work")?.ts ?? null;
  const approval = decisions.filter((row) => row.decision === "approved" && typeof row.run === "string").at(-1) ?? null;
  const approvedRun = approval ? runs.find((run) => run.id === approval.run) ?? null : null;
  const releases = readJsonl(join(workDir, "releases.jsonl"));
  const firstReadback = approval
    ? releases.find((row) => row.run === approval.run && row.status === "passed") ?? null
    : null;
  const rounds = approvedRun ? runs.filter((run) => Date.parse(run.startedAt) <= Date.parse(approvedRun.startedAt)) : runs;

  const verifyFailed = rounds.filter((run) => run.verified === "failed").length;
  const opposite = contradictions(repoRoot, workId, rounds);
  const verifyUnsteady = rounds.filter((run) => run.verified === "failed" && opposite(run).length > 0).length;

  // Findings per review round, and how many blocking ones came in rounds
  // after the first: those review only the change since the last reviewed
  // commit, which is the previous round's fixes. Pre-existing findings are
  // tracked separately because they do not automatically block.
  const findings = readFindingsAccount(repoRoot, workId).filter((row) => row.kind === "finding");
  const reviewedIds = new Set(rounds.filter((run) => run.reviewed).map((run) => run.id));
  const severity = Object.fromEntries(SEVERITIES.map((level) => [level, 0]));
  const blockingByRun = new Map();
  const inRoundFindings = [];
  for (const row of findings) {
    if (reviewedIds.has(row.run)) {
      inRoundFindings.push(row);
      if (severity[row.severity] !== undefined) severity[row.severity] += 1;
    }
    if (BLOCKING.has(row.severity) && !isPreExisting(row)) {
      blockingByRun.set(row.run, (blockingByRun.get(row.run) ?? 0) + 1);
    }
  }
  // Per-round figures cover the same rounds as the count: up to the
  // approved one when there is one.
  const reviewed = rounds.filter((run) => run.reviewed);
  const inRounds = new Set(reviewed.map((run) => run.id));
  const firstReviewed = reviewed[0]?.id ?? null;
  const counted = [...blockingByRun.entries()].filter(([run]) => inRounds.has(run));
  const blocking = counted.reduce((a, [, n]) => a + n, 0);
  const blockingLater = counted.filter(([run]) => run !== firstReviewed).reduce((a, [, n]) => a + n, 0);
  const findingsObservability = {
    total: inRoundFindings.length,
    withFile: inRoundFindings.filter((row) => typeof row.file === "string" && row.file.length > 0).length,
    withAnchor: inRoundFindings.filter((row) => Boolean(row.anchorFingerprint ?? anchorFingerprintFinding(row))).length,
    preExisting: inRoundFindings.filter(isPreExisting).length,
    repeatedAnchors: repeatedAnchors(inRoundFindings).length,
  };

  return {
    work: workId,
    earlierRuns,
    acceptedAt,
    firstReviewAt: first?.startedAt ?? null,
    approvedAt: approval?.ts ?? null,
    approvedRun: approval?.run ?? null,
    firstReadbackAt: firstReadback?.ts ?? null,
    segments: {
      acceptToFirstReview: acceptedAt && first ? ms(acceptedAt, first.startedAt) : null,
      firstReviewToReviewed: approvedRun?.reviewedAt && first ? ms(first.startedAt, approvedRun.reviewedAt) : null,
      waitForDecision: approvedRun?.decisionWaitMs ?? null,
      approvalToReadback: approval && firstReadback ? ms(approval.ts, firstReadback.ts) : null,
    },
    rounds: rounds.length,
    roundsFailedOrCancelled: rounds.filter((run) => ["FAILED", "CANCELLED"].includes(run.status)).length,
    verifyFailed,
    verifyUnsteady,
    verifyMs: rounds.map((run) => run.verifyMs).filter((value) => value !== null),
    reviewMs: rounds.map((run) => run.reviewMs).filter((value) => value !== null),
    blockingPerRound: reviewed.map((run) => blockingByRun.get(run.id) ?? 0),
    severity,
    blocking,
    blockingAfterFirstRound: blockingLater,
    findingsObservability,
  };
}

// A date (2026-11-25) or a full ISO time; a date that does not exist
// (2026-02-30) is refused rather than rolled over into the next month.
function sinceTime(since) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(T.+)?$/.exec(since);
  const at = Date.parse(since);
  if (match && Number.isFinite(at)) {
    const [, y, m, d] = match.map(Number);
    const day = new Date(0);
    day.setUTCFullYear(y, m - 1, d);
    if (day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d) return at;
  }
  throw new Error(`--since needs a date such as 2026-11-25, got ${since}`);
}

// Every work with a review started on or after `since` (an ISO date or
// time; all when null), or the one work named, and the summaries across
// them.
export function repositoryMetrics(repoRoot, { since = null, work = null } = {}) {
  const worksDir = join(repoRoot, "delivery", "work");
  const ledgers = readRunLedgers(repoRoot);
  const works = [];
  // Works whose only runs are of earlier versions (all of them only when
  // no --since: those runs have no rounds to date).
  const earlier = [];
  const from = since === null ? null : sinceTime(since);
  if (existsSync(worksDir)) {
    for (const entry of readdirSync(worksDir).sort()) {
      if (work !== null && entry !== work) continue;
      if (!existsSync(join(worksDir, entry, "work.md"))) continue;
      const metrics = workMetrics(repoRoot, entry, { ledgers });
      if (!metrics.firstReviewAt) {
        if (metrics.earlierRuns > 0 && from === null) earlier.push(metrics);
        continue;
      }
      if (from !== null && Date.parse(metrics.firstReviewAt) < from) continue;
      works.push(metrics);
    }
  }
  const all = (pick) => works.flatMap(pick);
  const severity = Object.fromEntries(SEVERITIES.map((level) => [level, works.reduce((sum, work) => sum + work.severity[level], 0)]));
  const blocking = works.reduce((sum, work) => sum + work.blocking, 0);
  const later = works.reduce((sum, work) => sum + work.blockingAfterFirstRound, 0);
  const roundsList = works.map((work) => work.rounds);
  const findingsObservability = {
    total: works.reduce((sum, work) => sum + work.findingsObservability.total, 0),
    withFile: works.reduce((sum, work) => sum + work.findingsObservability.withFile, 0),
    withAnchor: works.reduce((sum, work) => sum + work.findingsObservability.withAnchor, 0),
    preExisting: works.reduce((sum, work) => sum + work.findingsObservability.preExisting, 0),
    repeatedAnchors: works.reduce((sum, work) => sum + work.findingsObservability.repeatedAnchors, 0),
  };
  return {
    since,
    works: works.length,
    summary: {
      acceptToFirstReview: summary(works.map((work) => work.segments.acceptToFirstReview)),
      firstReviewToReviewed: summary(works.map((work) => work.segments.firstReviewToReviewed)),
      roundsPerWork: { ...summary(roundsList), mean: roundMean(roundsList) },
      verifyPerRound: summary(all((work) => work.verifyMs)),
      reviewPerRound: summary(all((work) => work.reviewMs)),
      waitForDecision: summary(works.map((work) => work.segments.waitForDecision)),
      approvalToReadback: summary(works.map((work) => work.segments.approvalToReadback)),
      blockingPerRound: summary(all((work) => work.blockingPerRound)),
    },
    rounds: works.reduce((sum, work) => sum + work.rounds, 0),
    roundsFailedOrCancelled: works.reduce((sum, work) => sum + work.roundsFailedOrCancelled, 0),
    verifyFailed: works.reduce((sum, work) => sum + work.verifyFailed, 0),
    verifyUnsteady: works.reduce((sum, work) => sum + work.verifyUnsteady, 0),
    worksOverThreeRounds: works.filter((work) => work.rounds > 3).length,
    severity,
    blocking,
    blockingAfterFirstRound: later,
    findingsObservability,
    perWork: works,
    earlierRunsLeftOut: [...works, ...earlier].reduce((sum, work) => sum + work.earlierRuns, 0),
    earlierWorksLeftOut: earlier.map((work) => work.work),
  };
}

const time = (value) => (value === null ? "-" : formatMs(value));
const pair = ({ n, median, p75 }, format = time) => (n === 0 ? "-" : `${format(median)} / ${format(p75)} (n=${n})`);
const count = (value) => String(value);

export function renderMetrics(metrics) {
  const { summary: s } = metrics;
  const lines = [
    `metrics: ${metrics.works} work(s) with a review${metrics.since ? ` since ${metrics.since}` : ""}; median / p75`,
    `  accepted -> first review          ${pair(s.acceptToFirstReview)}`,
    `  first review -> last review done  ${pair(s.firstReviewToReviewed)}`,
    `    rounds per work                 ${pair(s.roundsPerWork, count)}`,
    `    verify per round                ${pair(s.verifyPerRound)}`,
    `    review per round                ${pair(s.reviewPerRound)}`,
    `    rounds failed or cancelled      ${metrics.roundsFailedOrCancelled} of ${metrics.rounds}`,
    `    verify failed, not the code     ${metrics.verifyFailed === 0 ? "-" : `${metrics.verifyUnsteady} of ${metrics.verifyFailed} (passed on the same code in another round)`}`,
    `  reviewed -> approved (a person)   ${pair(s.waitForDecision)}`,
    `  approved -> first readback        ${pair(s.approvalToReadback)}`,
    `  blocking findings per round       ${pair(s.blockingPerRound, count)}`,
    `  findings by severity              ${SEVERITIES.map((level) => `${level} ${metrics.severity[level]}`).join(", ")}`,
    `  blocking findings after round 1   ${metrics.blocking === 0 ? "-" : `${metrics.blockingAfterFirstRound} of ${metrics.blocking} (${Math.round((100 * metrics.blockingAfterFirstRound) / metrics.blocking)}%)`}`,
  ];
  if (metrics.works > 0) {
    lines.push(
      `  rounds mean / >3 rounds           ${s.roundsPerWork.mean} / ${metrics.worksOverThreeRounds} of ${metrics.works} (${Math.round((100 * metrics.worksOverThreeRounds) / metrics.works)}%)`,
    );
  }
  const obs = metrics.findingsObservability;
  if (obs && obs.total > 0) {
    const filePct = Math.round((100 * obs.withFile) / obs.total);
    lines.push(
      `  structured findings               file ${obs.withFile}/${obs.total} (${filePct}%), anchor ${obs.withAnchor}/${obs.total}, pre-existing ${obs.preExisting}, repeated anchors ${obs.repeatedAnchors}`,
    );
  }
  if (metrics.earlierRunsLeftOut > 0 || metrics.earlierWorksLeftOut.length > 0) {
    lines.push(`  left out: ${metrics.earlierRunsLeftOut} run(s) of earlier versions, which held several rounds in one run${metrics.earlierWorksLeftOut.length ? `; ${metrics.earlierWorksLeftOut.length} work(s) have only such runs` : ""}`);
  }
  if (metrics.perWork.length > 0) {
    lines.push("per work: rounds, accepted -> first review, first review -> last review done, waiting for a person, approved -> readback");
    const width = Math.max(...metrics.perWork.map((work) => work.work.length));
    for (const work of metrics.perWork) {
      const seg = work.segments;
      const cells = [work.rounds, seg.acceptToFirstReview, seg.firstReviewToReviewed, seg.waitForDecision, seg.approvalToReadback]
        .map((value, index) => ` ${(index === 0 ? String(value) : time(value)).padStart(index === 0 ? 3 : 6)}`);
      lines.push(`  ${work.work.padEnd(width)} ${cells.join("")}`);
    }
  }
  return lines.join("\n");
}
