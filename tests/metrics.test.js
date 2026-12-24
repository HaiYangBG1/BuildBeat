// WORK-STATUS-METRICS: `status --metrics` sums up where delivery time goes,
// from the records BuildBeat already keeps. Real case: an owner asked why
// development to production had got slow, and the answer took a
// hand-written script joining run records, decisions, findings and
// runtime ledgers.

import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { percentile, workMetrics } from "../src/runtime/metrics.js";
import { ledgerCost } from "../src/runtime/work-cost.js";
import { cli, commit, decide, fixture, record, review, write } from "./support/review.js";

const WORK = "WORK-A";
const P1 = JSON.stringify({ findings: [{ severity: "P1", summary: "the feature file is empty in real use" }] });

// Two rounds: the first raises a P1, the second (after the fix) none, and
// the person approves the second.
function twoRounds() {
  const { root } = fixture({ prefix: "bb-metrics-" });
  commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n", "findings.json": P1 });
  assert.equal(review(root).status, 0);
  const candidate = commit(root, "fix the feature\n\nWork: WORK-A", { "findings.json": null });
  assert.equal(review(root).status, 0);
  const approved = decide(root, WORK, ["--action", "approve", "--candidate", candidate]);
  assert.equal(approved.status, 0, approved.all);
  return { root, candidate };
}

test("percentiles are nearest-rank, and empty is null", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 75), 5);
  assert.equal(percentile([4, 1, 3, 2], 50), 2);
  assert.equal(percentile([4, 1, 3, 2], 75), 3);
  assert.equal(percentile([1, Number.NaN, 2], 50), 1);
});

test("a work's segments, rounds and findings come from its records", () => {
  const { root } = twoRounds();
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.rounds, 2);
  assert.equal(metrics.approvedRun, "RUN-A-02");
  assert.equal(metrics.roundsFailedOrCancelled, 0);
  assert.deepEqual(metrics.blockingPerRound, [1, 0]);
  assert.deepEqual(metrics.severity, { P0: 0, P1: 1, P2: 0, P3: 0 });
  assert.equal(metrics.blocking, 1);
  assert.equal(metrics.blockingAfterFirstRound, 0);
  for (const segment of ["acceptToFirstReview", "firstReviewToReviewed", "waitForDecision"]) {
    assert.ok(Number.isFinite(metrics.segments[segment]) && metrics.segments[segment] >= 0, segment);
  }
  assert.equal(metrics.segments.approvalToReadback, null);
  assert.equal(metrics.verifyMs.length, 2);
  assert.equal(metrics.reviewMs.length, 2);
  // Run records carry the time per step from now on.
  assert.deepEqual(Object.keys(record(root, WORK, "RUN-A-02").cost.stepMs).sort(), ["review", "verify"]);
});

test("the readback segment runs from the approval to the first passing readback of the approved run", () => {
  const { root } = twoRounds();
  const approvedAt = workMetrics(root, WORK).approvedAt;
  const later = (minutes) => new Date(Date.parse(approvedAt) + minutes * 60_000).toISOString();
  const releases = join(root, "delivery", "work", WORK, "releases.jsonl");
  appendFileSync(releases, `${JSON.stringify({ ts: later(30), work: WORK, run: "RUN-A-02", status: "failed" })}\n`);
  appendFileSync(releases, `${JSON.stringify({ ts: later(90), work: WORK, run: "RUN-A-02", status: "passed" })}\n`);
  assert.equal(workMetrics(root, WORK).segments.approvalToReadback, 90 * 60_000);
});

test("status --metrics prints the summary, filters by --since and gives --json", () => {
  const { root } = twoRounds();
  const shown = cli(["status", "--repo", root, "--metrics"]);
  assert.equal(shown.status, 0, shown.all);
  assert.match(shown.out, /^metrics: 1 work\(s\) with a review; median \/ p75$/m);
  assert.match(shown.out, /^ {4}rounds per work +2 \/ 2 \(n=1\)$/m);
  assert.match(shown.out, /^ {4}rounds failed or cancelled +0 of 2$/m);
  assert.match(shown.out, /^ {2}findings by severity +P0 0, P1 1, P2 0, P3 0$/m);
  assert.match(shown.out, /^ {2}blocking findings after round 1 +0 of 1 \(0%\)$/m);
  assert.match(shown.out, /^ {2}WORK-A +2 /m);

  const json = JSON.parse(cli(["status", "--repo", root, "--metrics", "--json"]).out).metrics;
  assert.equal(json.works, 1);
  assert.equal(json.summary.roundsPerWork.median, 2);
  assert.equal(json.perWork[0].work, WORK);

  const future = cli(["status", "--repo", root, "--metrics", "--since", "2999-01-01"]);
  assert.match(future.out, /^metrics: 0 work\(s\) with a review since 2999-01-01;/);
  const other = JSON.parse(cli(["status", "--repo", root, "--metrics", "--work", "WORK-B", "--json"]).out).metrics;
  assert.equal(other.works, 0);
  const named = JSON.parse(cli(["status", "--repo", root, "--metrics", "--work", WORK, "--json"]).out).metrics;
  assert.equal(named.works, 1);
  assert.equal(named.perWork[0].work, WORK);
});

test("--metrics and --since are refused where they do not apply", () => {
  const { root } = fixture({ prefix: "bb-metrics-" });
  const cases = [
    [["--metrics", "--since", "soon"], /^error: --since needs a date such as 2026-11-25, got soon$/m],
    [["--metrics", "--since", "2026-02-30"], /^error: --since needs a date such as 2026-11-25, got 2026-02-30$/m],
    [["--metrics", "--since", "0050-02-30"], /^error: --since needs a date such as 2026-11-25, got 0050-02-30$/m],
    [["--metrics", "--releases"], /^error: status: --metrics goes with --work and --since only$/m],
    [["--metrics", "--all-repos"], /^error: status: --metrics goes with --work and --since only$/m],
    [["--since", "2026-11-25"], /^error: status: --since goes with --metrics$/m],
  ];
  // A date in the first century is a date.
  assert.equal(cli(["status", "--repo", root, "--metrics", "--since", "0050-02-28"]).status, 0);
  for (const [args, pattern] of cases) {
    const result = cli(["status", "--repo", root, ...args]);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.err, pattern, args.join(" "));
  }
});

test("runs of earlier versions are left out of the figures and counted", () => {
  const { root } = twoRounds();
  // A run record of an earlier version: no pass, several rounds in one run.
  write(root, `delivery/work/${WORK}/runs/RUN-A-00/run-record.json`, JSON.stringify({
    run: "RUN-A-00", work: WORK, startedAt: "2000-01-01T00:00:00.000Z", finishedAt: "2000-01-01T00:10:00.000Z",
    terminal: { status: "SUCCEEDED" }, attempts: { review: 3 }, cost: { humanWaits: 4 },
  }));
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.rounds, 2);
  assert.equal(metrics.earlierRuns, 1);
  // An earlier run started with build steps: its start is no review.
  assert.notEqual(metrics.firstReviewAt, "2000-01-01T00:00:00.000Z");
  assert.match(cli(["status", "--repo", root, "--metrics"]).out, /^ {2}left out: 1 run\(s\) of earlier versions, which held several rounds in one run$/m);
});

test("a review that broke without asking anyone reached no verdict", () => {
  const { root } = fixture({ prefix: "bb-metrics-" });
  commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n", "findings.json": P1 });
  assert.equal(review(root).status, 0);
  // A later run whose reviewer wrote a report and then timed out.
  write(root, `delivery/work/${WORK}/runs/RUN-A-02/run-record.json`, JSON.stringify({
    run: "RUN-A-02", work: WORK, pass: true, startedAt: new Date(Date.now() + 1000).toISOString(),
    terminal: { status: "CANCELLED" }, cost: { humanWaits: 0 },
    evidence: [
      { kind: "command", ref: ".buildbeat/runtime/runs/RUN-A-02/logs/verify-1.log", status: "passed" },
      { kind: "review", ref: ".buildbeat/runtime/runs/RUN-A-02/outputs/review-1.json", status: "passed" },
    ],
  }));
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.rounds, 2);
  assert.deepEqual(metrics.blockingPerRound, [1]);
});

test("a step closed by a later review adds no time; a step that crashed while running does", () => {
  const started = { type: "STEP_STARTED", ts: "2026-01-01T00:00:00.000Z", data: { step: "verify", attempt: 1 } };
  const crashed = (ts) => ({ type: "STEP_FINISHED", ts, data: { step: "verify", attempt: 1, status: "crashed", infra: true } });
  const closedLater = { events: [started, { type: "RUN_INTERRUPTED", ts: "2026-01-02T00:00:00.000Z", data: {} }, crashed("2026-01-02T00:00:00.000Z")] };
  assert.deepEqual(ledgerCost(closedLater).stepMs, {});
  const killedWhileRunning = { events: [started, crashed("2026-01-01T00:05:00.000Z")] };
  assert.deepEqual(ledgerCost(killedWhileRunning).stepMs, { verify: 300_000 });
});

test("a review after the approval stays out of the approved rounds' figures", () => {
  const { root } = twoRounds();
  commit(root, "one more change\n\nWork: WORK-A", { "src/feature.txt": "more\n", "findings.json": P1 });
  assert.equal(review(root).status, 0);
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.rounds, 2);
  assert.equal(metrics.verifyMs.length, 2);
  assert.deepEqual(metrics.blockingPerRound, [1, 0]);
  assert.equal(metrics.blocking, 1);
});

test("metrics report mean rounds, >3-round share, structured observability and exclude pre_existing from blocking", () => {
  const { root } = fixture({ prefix: "bb-metrics-structured-" });
  const roundFindings = [
    [
      { severity: "P1", file: "src/api.js", line: 10, category: "auth", scope: "new", summary: "round 1 auth gap" },
      { severity: "P1", file: "src/legacy.js", line: 5, category: "style", scope: "pre_existing", summary: "old debt" },
    ],
    [
      { severity: "P1", file: "src/api.js", line: 22, category: "auth", scope: "new", summary: "round 2 auth still missing" },
    ],
    [
      { severity: "P1", file: "src/api.js", line: 35, category: "auth", scope: "new", summary: "round 3 auth edge" },
    ],
    [],
  ];
  let lastSha = null;
  for (const [idx, findings] of roundFindings.entries()) {
    lastSha = commit(root, `round ${idx + 1}\n\nWork: ${WORK}`, {
      "src/feature.txt": `r${idx + 1}\n`,
      "findings.json": JSON.stringify({ findings }),
    });
    assert.equal(review(root).status, 0);
  }
  assert.equal(decide(root, WORK, ["--action", "approve", "--candidate", lastSha]).status, 0);

  const json = JSON.parse(cli(["status", "--repo", root, "--metrics", "--json"]).out).metrics;
  assert.equal(json.worksOverThreeRounds, 1);
  assert.equal(json.summary.roundsPerWork.mean, 4);
  // Pre-existing P1 is NOT counted as blocking, only the 3 new P1s are.
  assert.equal(json.blocking, 3);
  assert.equal(json.blockingAfterFirstRound, 2);
  assert.deepEqual(json.findingsObservability, {
    total: 4,
    withFile: 4,
    withAnchor: 4,
    preExisting: 1,
    repeatedAnchors: 1,
  });

  const shown = cli(["status", "--repo", root, "--metrics"]).out;
  assert.match(shown, /rounds mean \/ >3 rounds +4 \/ 1 of 1 \(100%\)/);
  assert.match(shown, /structured findings +file 4\/4 \(100%\), anchor 4\/4, pre-existing 1, repeated anchors 1/);
});
