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
    [["--metrics", "--releases"], /^error: status: --metrics goes with --work and --since only$/m],
    [["--metrics", "--all-repos"], /^error: status: --metrics goes with --work and --since only$/m],
    [["--since", "2026-11-25"], /^error: status: --since goes with --metrics$/m],
  ];
  for (const [args, pattern] of cases) {
    const result = cli(["status", "--repo", root, ...args]);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.err, pattern, args.join(" "));
  }
});

test("a run of an earlier version counts as a round; a review that broke reached no verdict", () => {
  const { root } = twoRounds();
  // A run record of an earlier version: no pass, no time per step.
  write(root, `delivery/work/${WORK}/runs/RUN-A-00/run-record.json`, JSON.stringify({
    run: "RUN-A-00", work: WORK, startedAt: "2000-01-01T00:00:00.000Z", finishedAt: "2000-01-01T00:10:00.000Z",
    terminal: { status: "CANCELLED" }, attempts: { review: 1 }, cost: { humanWaits: 0 },
    evidence: [{ kind: "review", ref: ".buildbeat/runtime/runs/RUN-A-00/outputs/review-1.json", status: "passed" }],
  }));
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.rounds, 3);
  assert.equal(metrics.firstReviewAt, "2000-01-01T00:00:00.000Z");
  // It ended CANCELLED without asking anyone: its report is no verdict.
  assert.deepEqual(metrics.blockingPerRound, [1, 0]);
  assert.equal(metrics.verifyMs.length, 2);
});

test("a step closed as crashed by a later review adds no time", () => {
  const ledger = {
    events: [
      { type: "STEP_STARTED", ts: "2026-01-01T00:00:00.000Z", data: { step: "verify", attempt: 1 } },
      { type: "STEP_FINISHED", ts: "2026-01-02T00:00:00.000Z", data: { step: "verify", attempt: 1, status: "crashed", infra: true } },
    ],
  };
  assert.deepEqual(ledgerCost(ledger).stepMs, {});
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
